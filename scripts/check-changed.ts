import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readGraph, parseDiff } from "../.github/scripts/ci-changes.mjs";
import { localPlan } from "../.github/scripts/local-check.mjs";
import { pnpmInvocation } from "./pnpm-invocation.js";

const root = resolve(import.meta.dirname, "..");
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
// Prettier refuses a symbolic link named on its command line, and the files a
// link reaches are checked at their own paths. Git lists another repository as a folder.
export function checkablePaths(directory: string, files: readonly string[]) {
  return files.filter((file) => {
    try {
      return lstatSync(resolve(directory, file)).isFile();
    } catch {
      return false;
    }
  });
}
// `pretest` only builds the Go file helper. Its own suite takes about 30 s and tests nothing
// else, so it runs here when the helper or its script changed; `pnpm test` always runs it.
export const nativeHelperCommands = (files: readonly string[]) =>
  files.some(
    (file) =>
      file.startsWith("apps/runner/native-fs-helper/") || file === "apps/runner/package.json",
  )
    ? [["--filter", "@opensteer/runner", "test:native-fs"]]
    : [];
export const branchPoint = (base: string) => git("merge-base", "HEAD", base).trim();
/** Files that differ from `commit`: committed, uncommitted, new and deleted ones. */
export function changedFiles(commit: string): string[] {
  return [
    ...new Set([
      ...parseDiff(git("diff", "--name-only", "--no-renames", "-z", commit)),
      ...parseDiff(git("ls-files", "--others", "--exclude-standard", "-z")),
    ]),
  ];
}
// An unreadable diff or graph fails the command: there is no full local fallback
// that could stand in for the changed-file checks.
export function changedPlan(base: string) {
  const ancestor = branchPoint(base);
  const files = changedFiles(ancestor);
  const present = checkablePaths(
    root,
    parseDiff(git("ls-files", "--cached", "--others", "--exclude-standard", "-z")),
  );
  const repo = {
    tracked: present,
    read: (file: string) => {
      try {
        return readFileSync(resolve(root, file), "utf8");
      } catch {
        return undefined;
      }
    },
    readBase: (file: string) => {
      try {
        return git("show", `${ancestor}:${file}`);
      } catch {
        return undefined;
      }
    },
  };
  const plan = localPlan(
    files,
    readGraph(root),
    present,
    readGraph(root, ancestor),
    process.platform,
    repo,
  );
  return { ...plan, commands: [...plan.commands, ...nativeHelperCommands(files)] };
}
const usage = `Usage: pnpm check:changed [--base REF] [--dry-run] [--integration-runner PATH] [--help]

Selects and runs the checks affected by changes since merge-base(HEAD, --base).

Options:
  --base REF                   Base git ref (default: origin/main)
  --dry-run                    Print the selection plan without running commands
  --integration-runner PATH    Custom executable for selected integration shards
  -h, --help                   Show this help
`;

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    options: {
      base: { type: "string", default: "origin/main" },
      "dry-run": { type: "boolean" },
      "integration-runner": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    process.exit(0);
  }
  const plan = changedPlan(values.base!);
  console.log(JSON.stringify(plan, null, 2));
  if (plan.full)
    console.log("CI runs the full suite for these inputs; this runs the changed-file checks.");
  if (!plan.tests.length)
    console.log(
      "No changed or sibling tests selected; provide a focused journey for behavior changes.",
    );
  if (!values["dry-run"]) {
    const [node, pnpm] = pnpmInvocation(process.env);
    for (const args of plan.commands) {
      const runner = values["integration-runner"];
      const commands: readonly (readonly [string, readonly string[]])[] =
        runner && args[0] === "test:integration"
          ? Array.from({ length: Math.ceil((args.length - 2) / 3) }, (_, index) => [
              resolve(runner),
              args.slice(2 + index * 3, 5 + index * 3),
            ])
          : [[node, [pnpm, ...args]]];
      for (const [command, parameters] of commands) {
        const result = spawnSync(command, parameters, { cwd: root, stdio: "inherit" });
        if (result.status !== 0) {
          process.exitCode = result.status ?? 1;
          break;
        }
      }
      if (process.exitCode) break;
    }
  }
}
