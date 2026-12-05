import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, lstatSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const fullFormatTriggers = new Set([
  ".prettierrc.json",
  ".prettierignore",
  "package.json",
  "pnpm-lock.yaml",
]);

function parseNulList(text) {
  if (!text) return [];
  if (!text.endsWith("\0")) throw new Error("Diff is not NUL terminated");
  return text.slice(0, -1).split("\0").filter(Boolean);
}

function isCheckableFile(root, file) {
  try {
    const stat = lstatSync(resolve(root, file));
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Computes the Prettier commands for the lint job.
 * Pull requests format-check only changed files unless Prettier configuration or
 * root manifests changed (or git diff fails, which fails closed to full). Main
 * pushes, scheduled runs and manual dispatches always run the full check.
 */
export function prettierCommands({
  event = process.env.CI_EVENT ?? "",
  base = "HEAD^1",
  root = process.cwd(),
  changedFiles,
  existingFiles,
} = {}) {
  const full = [{ label: "format:check", command: "pnpm", args: ["format:check"] }];
  if (event !== "pull_request") return full;
  let allChanged = changedFiles;
  let presentChanged = existingFiles;
  if (!allChanged || !presentChanged) {
    try {
      allChanged = parseNulList(
        execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"], {
          cwd: root,
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        }),
      );
      presentChanged = parseNulList(
        execFileSync(
          "git",
          ["diff", "--name-only", "--diff-filter=ACMR", "--no-renames", "-z", base, "HEAD"],
          {
            cwd: root,
            encoding: "utf8",
            maxBuffer: 64 * 1024 * 1024,
          },
        ),
      ).filter((file) => isCheckableFile(root, file));
    } catch {
      return full;
    }
  }
  if (allChanged.some((file) => fullFormatTriggers.has(file))) return full;
  if (!presentChanged.length) return [];
  const commands = [];
  for (let start = 0; start < presentChanged.length; start += 400) {
    const chunk = presentChanged.slice(start, start + 400);
    commands.push({
      label: `format:check (changed ${start + 1}-${start + chunk.length}/${presentChanged.length})`,
      command: "pnpm",
      args: ["exec", "prettier", "--check", "--ignore-unknown", "--", ...chunk],
    });
  }
  return commands;
}

/**
 * Builds the three independent check groups that run concurrently in the lint job.
 * Every check runs without skipping or weakening; only Prettier narrows on PRs.
 */
export function lintGroups({
  event = process.env.CI_EVENT ?? "",
  base = "HEAD^1",
  root = process.cwd(),
  changedFiles,
  existingFiles,
} = {}) {
  const ciScriptTests = readdirSync(resolve(root, ".github/scripts"))
    .filter((file) => file.endsWith(".test.mjs"))
    .sort()
    .map((file) => `.github/scripts/${file}`);
  return [
    {
      name: "format",
      steps: prettierCommands({ event, base, root, changedFiles, existingFiles }),
    },
    {
      name: "oxlint",
      steps: [{ label: "pnpm lint", command: "pnpm", args: ["lint"] }],
    },
    {
      name: "policy-and-ci-tests",
      steps: [
        {
          label: "pnpm audit",
          command: "pnpm",
          args: ["audit", "--prod", "--audit-level=high"],
        },
        {
          label: "casa-readiness-check.test.mjs",
          command: process.execPath,
          args: ["--test", "scripts/security/casa-readiness-check.test.mjs"],
        },
        {
          label: "casa-readiness-check.mjs",
          command: process.execPath,
          args: ["scripts/security/casa-readiness-check.mjs"],
        },
        {
          label: "ci-stable-api.mjs",
          command: process.execPath,
          args: [".github/scripts/ci-stable-api.mjs"],
        },
        {
          label: "quarantine.ts",
          command: "pnpm",
          args: ["exec", "tsx", "scripts/quarantine.ts"],
        },
        {
          label: "product-name-spelling.test.ts",
          command: "pnpm",
          args: ["exec", "vitest", "run", "tests/product-name-spelling.test.ts"],
        },
        {
          label: ".github/scripts/*.test.mjs",
          command: process.execPath,
          args: ["--test", ...ciScriptTests],
        },
        {
          label: "fork-safety.mjs",
          command: process.execPath,
          args: [".github/scripts/fork-safety.mjs", ".github/workflows/ci.yml"],
        },
      ],
    },
  ];
}

function runStep(step, root) {
  return new Promise((resolveStep) => {
    const started = performance.now();
    const child = spawn(step.command, step.args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (error) => {
      resolveStep({
        ...step,
        ok: false,
        seconds: (performance.now() - started) / 1000,
        output: `${Buffer.concat(chunks).toString("utf8")}\n${error.message}\n`,
      });
    });
    child.on("close", (code, signal) => {
      resolveStep({
        ...step,
        ok: code === 0,
        code: code ?? signal ?? "unknown",
        seconds: (performance.now() - started) / 1000,
        output: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

async function runGroup(group, root) {
  const results = [];
  for (const step of group.steps) {
    const result = await runStep(step, root);
    results.push(result);
    if (!result.ok) break;
  }
  return { name: group.name, results };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = process.cwd();
  const groups = lintGroups({ root });
  const settled = await Promise.all(groups.map((group) => runGroup(group, root)));
  const failed = [];
  for (const group of settled) {
    process.stdout.write(`\n=== lint group: ${group.name} ===\n`);
    if (!group.results.length) {
      process.stdout.write("(no changed files to check)\n");
      continue;
    }
    for (const result of group.results) {
      process.stdout.write(
        `\n--- ${result.label} (${result.ok ? "ok" : `FAIL ${result.code}`}, ${result.seconds.toFixed(1)}s) ---\n`,
      );
      if (result.output) process.stdout.write(result.output);
      if (!result.ok) failed.push(result);
    }
  }
  if (failed.length) {
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      const lines = [
        "### Lint failures",
        "",
        "Reproduce locally:",
        "```sh",
        ...failed.map((item) => {
          const bin = item.command === process.execPath ? "node" : item.command;
          return `${bin} ${item.args.join(" ")}`;
        }),
        "```",
        "",
      ];
      appendFileSync(summaryPath, lines.join("\n"));
    }
    process.exitCode = 1;
  }
}
