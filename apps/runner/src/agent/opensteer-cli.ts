import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Every Runner bundle defines this through `runnerBuildPlugins`. */
declare const __OPENSTEER_CLI_SOURCE__: string | undefined;

/** The CLI as the checkout has it: what source runs read and each build embeds. */
export function readOpensteerCliSource(): string {
  return readFileSync(new URL("../../cli/opensteer-cli.mjs", import.meta.url), "utf8");
}

/**
 * The `opensteer` CLI's text. Resolved as the Runner loads, so a bundle built
 * without it never starts instead of failing in the first script that calls
 * Opensteer.
 */
const opensteerCliSource: string = (() => {
  if (typeof __OPENSTEER_CLI_SOURCE__ !== "undefined") return __OPENSTEER_CLI_SOURCE__;
  try {
    return readOpensteerCliSource();
  } catch (cause) {
    throw new Error(
      "This Runner carries no opensteer CLI: bundle it with runnerBuildPlugins (scripts/runner-build-options.ts)",
      { cause },
    );
  }
})();

const scriptName = "opensteer-cli.mjs";

// Each launcher runs the CLI beside it with the Runner's own Node (`OPENSTEER_NODE`).
const posixLauncher = `#!/bin/sh
set -eu
directory=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "\${OPENSTEER_NODE:-node}" "$directory/${scriptName}" "$@"
`;
// The module runs as a command too (`"$OPENSTEER_CLI" tool ...`), with that same Node: a shell
// takes the second line as its program, JavaScript as a string and a comment.
const posixModuleHeader = `#!/bin/sh
":" //; exec "\${OPENSTEER_NODE:-node}" "$0" "$@"
`;
const windowsLauncher = [
  "@echo off",
  'if defined OPENSTEER_NODE (set "_NODE=%OPENSTEER_NODE%") else (set "_NODE=node")',
  `"%_NODE%" "%~dp0${scriptName}" %*`,
  "",
].join("\r\n");

/** Where a Runner's scripts find the `opensteer` command. */
export interface OpensteerCli {
  /** Holds the `opensteer` command and nothing else a script can run: safe to put on `PATH`. */
  readonly directory: string;
  /** The CLI module itself, for `node "$OPENSTEER_CLI"` or, except on Windows, on its own. */
  readonly scriptPath: string;
}

/**
 * Writes this Runner's own `opensteer` command into `directory`, replacing an
 * earlier Runner's. Each file is moved into place whole, so a script already
 * running the command never reads half of it.
 */
export function installOpensteerCli(directory: string): OpensteerCli {
  directory = resolve(directory);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const place = (name: string, text: string, mode: number) => {
    const target = join(directory, name);
    const pending = `${target}.${process.pid}.tmp`;
    // Created afresh, so it carries `mode` (a umask only clears group and other bits).
    rmSync(pending, { force: true });
    writeFileSync(pending, text, { flag: "wx", mode });
    renameSync(pending, target);
  };
  if (process.platform === "win32") {
    place(scriptName, opensteerCliSource, 0o600);
    place("opensteer.cmd", windowsLauncher, 0o700);
  } else {
    place(scriptName, opensteerCliSource.replace(/^#!.*\n/u, posixModuleHeader), 0o700);
    place("opensteer", posixLauncher, 0o700);
  }
  return { directory, scriptPath: join(directory, scriptName) };
}
