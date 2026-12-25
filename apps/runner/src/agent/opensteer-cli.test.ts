import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { installOpensteerCli, readOpensteerCliSource } from "./opensteer-cli.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function temporaryDirectory(): Promise<string> {
  // The space proves the launcher quotes its own location.
  const root = await mkdtemp(join(tmpdir(), "opensteer cli "));
  roots.push(root);
  return join(root, "installed cli");
}

describe.skipIf(process.platform === "win32")("installOpensteerCli", () => {
  it("writes the CLI and one POSIX launcher, private to the Runner, and reinstalls in place", async () => {
    const directory = await temporaryDirectory();
    const installed = installOpensteerCli(directory);

    expect(installed).toEqual({
      directory,
      scriptPath: join(directory, "opensteer-cli.mjs"),
    });
    expect((await readdir(directory)).sort()).toEqual(["opensteer", "opensteer-cli.mjs"]);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(installed.scriptPath)).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, "opensteer"))).mode & 0o777).toBe(0o700);
    const afterFirstLine = (text: string) => text.slice(text.indexOf("\n") + 1);
    expect(await readFile(installed.scriptPath, "utf8")).toContain(
      afterFirstLine(readOpensteerCliSource()),
    );

    expect(installOpensteerCli(directory)).toEqual(installed);
    expect((await readdir(directory)).sort()).toEqual(["opensteer", "opensteer-cli.mjs"]);
    expect(await readFile(installed.scriptPath, "utf8")).toContain(
      afterFirstLine(readOpensteerCliSource()),
    );
  });

  it("runs the CLI beside the launcher with OPENSTEER_NODE through a real sh", async () => {
    const { directory } = installOpensteerCli(await temporaryDirectory());

    // `--help` exits 0 with its usage on stderr.
    const { stderr } = await execFileAsync("/bin/sh", ["-c", "opensteer --help"], {
      env: {
        OPENSTEER_NODE: process.execPath,
        PATH: [directory, "/usr/bin", "/bin"].join(":"),
      },
    });

    expect(stderr).toContain("opensteer tool <name>");
  });

  it("runs what OPENSTEER_CLI names, as a command and as a module, with no other Node around", async () => {
    const { scriptPath } = installOpensteerCli(await temporaryDirectory());
    const env = { OPENSTEER_NODE: process.execPath, PATH: "/usr/bin:/bin" };

    for (const [command, arguments_] of [
      [scriptPath, ["--help"]],
      [process.execPath, [scriptPath, "--help"]],
    ] as const)
      expect((await execFileAsync(command, arguments_, { env })).stderr).toContain(
        "opensteer tool <name>",
      );
  });

  it("writes only the Windows launcher on Windows", async () => {
    const directory = await temporaryDirectory();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      installOpensteerCli(directory);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }

    expect((await readdir(directory)).sort()).toEqual(["opensteer-cli.mjs", "opensteer.cmd"]);
    expect(await readFile(join(directory, "opensteer.cmd"), "utf8")).toBe(
      [
        "@echo off",
        'if defined OPENSTEER_NODE (set "_NODE=%OPENSTEER_NODE%") else (set "_NODE=node")',
        '"%_NODE%" "%~dp0opensteer-cli.mjs" %*',
        "",
      ].join("\r\n"),
    );
  });
});
