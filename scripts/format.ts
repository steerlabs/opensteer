import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { formatsEverything } from "../.github/scripts/ci-lint.mjs";
import { branchPoint, changedFiles, checkablePaths } from "./check-changed.js";

const root = resolve(import.meta.dirname, "..");

// Windows takes 32,767 characters on a command line, quotes around names with spaces included.
const longestCommandLine = 30_000;

/**
 * What Prettier reads. CI checks every file on main, so on a branch only a file it changed can
 * be formatted wrongly, unless the branch changed how Prettier formats all of them.
 */
export function formatPaths(options: {
  readonly named: readonly string[];
  readonly ci: boolean;
  /** Deleted files too; undefined when Git cannot say what changed. */
  readonly changed: () => readonly string[] | undefined;
  readonly checkable: (files: readonly string[]) => readonly string[];
}): readonly string[] {
  if (options.named.length) return options.named;
  const changed = options.ci ? undefined : options.changed();
  if (!changed || changed.some(formatsEverything)) return ["."];
  const files = options.checkable(changed);
  return files.join('" "').length > longestCommandLine ? ["."] : files;
}

const usage = `Usage: pnpm format [PATH...]
       pnpm format:check [PATH...]

Formats, or checks the format of, the files this checkout changed since it left origin/main,
uncommitted and new ones too. CI checks every file on main.

  PATH    Files or folders to take instead; . is the whole repository, which takes minutes.

The whole repository is also read in CI, when origin/main is unknown, when very many files
changed, and when a change can affect every file: Prettier's configuration, the root
package.json or the lockfile.
`;

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [mode, ...rest] = process.argv.slice(2);
  if ([mode, ...rest].some((argument) => argument === "--help" || argument === "-h")) {
    process.stdout.write(usage);
    process.exit(0);
  }
  if (mode !== "--check" && mode !== "--write") throw new Error(usage);
  const paths = formatPaths({
    named: rest.filter((argument) => argument !== "--"),
    ci: Boolean(process.env.CI),
    changed: () => {
      try {
        return changedFiles(branchPoint("origin/main"));
      } catch {
        return undefined;
      }
    },
    checkable: (files) => checkablePaths(root, files),
  });
  if (!paths.length) {
    console.log("No changed file to read; CI checks the others on main.");
    process.exit(0);
  }
  console.log(
    paths.includes(".")
      ? "Reading every file of the repository."
      : `Reading ${paths.length} changed or named ${paths.length === 1 ? "path" : "paths"}.`,
  );
  const manifest = createRequire(import.meta.url).resolve("prettier/package.json");
  const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin: string };
  const result = spawnSync(
    process.execPath,
    [join(dirname(manifest), bin), mode, "--ignore-unknown", "--", ...paths],
    { cwd: root, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
