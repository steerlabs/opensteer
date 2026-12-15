import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, lstatSync, readdirSync } from "node:fs";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// What can change how Prettier formats a file it was not asked about: its configuration, its
// version (the root manifest and lockfile), and the files it skips.
const formatsEverything = (file) =>
  file === "package.json" ||
  file === "pnpm-lock.yaml" ||
  /^(\.prettierrc.*|\.prettierignore|\.editorconfig|prettier\.config\..*)$/.test(basename(file));

/**
 * The lint job's checks, in three groups that run at once: they share no inputs or outputs.
 * Prettier checks every file on main, scheduled and manual runs, and on a pull request only
 * the files it adds or changes (`changed`, null when unknown), which the base already holds
 * formatted.
 */
export function lintGroups(event, changed, isFile = () => true) {
  const narrow = event === "pull_request" && changed && !changed.some(formatsEverything);
  const formatted = narrow ? changed.filter(isFile) : [];
  const node = (...args) => ["node", ...args];
  return {
    format: !narrow
      ? [["pnpm", "format:check"]]
      : formatted.length
        ? [["pnpm", "exec", "prettier", "--check", "--ignore-unknown", "--", ...formatted]]
        : [],
    oxlint: [["pnpm", "lint"]],
    policy: [
      ["pnpm", "audit", "--prod", "--audit-level=high"],
      node("--test", "scripts/security/casa-readiness-check.test.mjs"),
      node("scripts/security/casa-readiness-check.mjs"),
      node(".github/scripts/ci-released-api.mjs"),
      // Only lint has both parents of the PR merge. Check a refreshed wire
      // snapshot against the base branch before accepting it as the new contract.
      ...(event === "pull_request" &&
      (!changed || changed.includes("packages/protocol/src/personal-wire.baseline.json"))
        ? [["pnpm", "exec", "vitest", "run", "packages/protocol/src/personal-wire.test.ts"]]
        : []),
      ["pnpm", "exec", "tsx", "scripts/quarantine.ts"],
      ["pnpm", "exec", "tsx", "scripts/account-wire.ts"],
      // Prose guards: docs-only changes run no test lane, so lint carries them.
      [
        "pnpm",
        "exec",
        "vitest",
        "run",
        "tests/product-name-spelling.test.ts",
        "tests/docs-references.test.ts",
        "tests/telemetry-docs.test.ts",
        "apps/control-plane/src/server/monitoring-files.test.ts",
      ],
      node(
        "--test",
        ...readdirSync(".github/scripts")
          .filter((file) => file.endsWith(".test.mjs"))
          .sort()
          .map((file) => `.github/scripts/${file}`),
      ),
      node(".github/scripts/fork-safety.mjs", ".github/workflows/ci.yml"),
    ],
  };
}

/** Runs a group's commands in order, stopping at the first failure; output is kept per group. */
async function runGroup(commands) {
  const output = [];
  for (const [command, ...args] of commands) {
    output.push(`$ ${[command, ...args].join(" ").slice(0, 300)}\n`);
    const code = await new Promise((done) => {
      const child = spawn(command === "node" ? process.execPath : command, args, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", (chunk) => output.push(chunk));
      child.stderr.on("data", (chunk) => output.push(chunk));
      child.on("error", (error) => done(error.message));
      child.on("close", (status, signal) => done(status ?? signal));
    });
    if (code !== 0) return { output, failed: [command, ...args] };
  }
  return { output };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node .github/scripts/ci-lint.mjs\nRuns CI formatting, lint and policy checks. Pull requests use the merge commit to select files.",
    );
    process.exit(0);
  }
  let changed = null;
  if (process.env.CI_EVENT === "pull_request")
    try {
      // The pull request's merge commit against the base it was merged onto.
      const diff = execFileSync(
        "git",
        ["diff", "--name-only", "--no-renames", "--diff-filter=d", "-z", "HEAD^1", "HEAD"],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      changed = diff.split("\0").filter(Boolean);
    } catch (error) {
      console.warn(`Checking every file's format: ${String(error)}`);
    }
  const isFile = (file) => {
    try {
      return lstatSync(file).isFile();
    } catch {
      return false;
    }
  };
  const groups = Object.entries(lintGroups(process.env.CI_EVENT, changed, isFile));
  const results = await Promise.all(groups.map(([, commands]) => runGroup(commands)));
  const failed = [];
  for (const [index, [name]] of groups.entries()) {
    process.stdout.write(`\n=== ${name}\n`);
    for (const chunk of results[index].output) process.stdout.write(chunk);
    // A narrowed Prettier run reproduces as the whole check.
    if (results[index].failed)
      failed.push(name === "format" ? "pnpm format:check" : results[index].failed.join(" "));
  }
  if (failed.length) {
    console.error(`\nFailed:\n${failed.map((command) => `  ${command}`).join("\n")}`);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        ["### Lint failures", "", "Reproduce locally:", "```sh", ...failed, "```", ""].join("\n"),
      );
    process.exitCode = 1;
  }
}
