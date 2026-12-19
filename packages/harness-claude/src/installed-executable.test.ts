import { chmod, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  inspectClaudeExecutable,
  parseWindowsClaudeShimTarget,
  resolveClaudeExecutable,
} from "./executable.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function cli(version = "2.1.295") {
  const root = await mkdtemp(join(tmpdir(), "installed-claude-"));
  roots.push(root);
  const executable = join(root, "claude");
  await writeFile(executable, `#!/bin/sh\nprintf '%s\\n' '${version} (Claude Code)'\n`);
  await chmod(executable, 0o755);
  return { root, executable };
}

function windowsFiles(
  ...entries: (string | { readonly path: string; readonly content: string })[]
) {
  const contents = new Map<string, string>();
  const files = new Set<string>();
  for (const entry of entries) {
    if (typeof entry === "string") files.add(entry);
    else {
      files.add(entry.path);
      contents.set(entry.path, entry.content);
    }
  }
  const isFile = (candidate: string) => files.has(candidate);
  return {
    isExecutable: isFile,
    isExecutionAlias: () => false,
    isFile,
    readStart: (candidate: string, bytes: number) => {
      const text = contents.get(candidate);
      if (text === undefined) return undefined;
      return new TextEncoder().encode(text).subarray(0, bytes);
    },
  };
}

describe("installed Claude executable", () => {
  it("uses the supplied login-shell PATH, even when the process PATH differs", async () => {
    const { root, executable } = await cli();
    expect(resolveClaudeExecutable("claude", { PATH: root })).toBe(executable);
  });
  it("honors an explicit configured executable over PATH", async () => {
    const { executable } = await cli();
    expect(resolveClaudeExecutable(executable, { PATH: "/missing" })).toBe(executable);
    await expect(inspectClaudeExecutable(executable, { PATH: "/missing" })).resolves.toEqual({
      status: "available",
      executable,
      version: "2.1.295",
    });
  });
  it.each(["cmd", "bat", "ps1"])(
    "resolves a Windows .%s shim to the native npm entry",
    (extension) => {
      const shim = `C:\\Users\\person\\npm\\claude.${extension}`;
      const native =
        "C:\\Users\\person\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
      expect(resolveClaudeExecutable(shim, {}, "win32", windowsFiles(shim, native))).toBe(native);
    },
  );
  it("supports older Windows npm packages with cli.js", () => {
    const script = "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
    expect(
      resolveClaudeExecutable(
        "claude",
        { Path: "C:\\npm" },
        "win32",
        windowsFiles("C:\\npm\\claude.cmd", script),
      ),
    ).toBe(script);
  });
  it("does not return a Windows launcher when its target is absent", () => {
    expect(
      resolveClaudeExecutable(
        "C:\\npm\\claude.cmd",
        {},
        "win32",
        windowsFiles("C:\\npm\\claude.cmd"),
      ),
    ).toBeUndefined();
  });
  it("uses the Runner's Node port when probing a legacy JavaScript CLI", async () => {
    const { root } = await cli();
    const script = join(root, "cli.js");
    const node = join(root, "runner-node");
    const marker = join(root, "node-used");
    await writeFile(script, 'console.log("2.1.295 (Claude Code)");');
    await writeFile(
      node,
      `#!/bin/sh\nprintf used > '${marker}'\nexec '${process.execPath}' "$@"\n`,
    );
    await chmod(node, 0o755);
    await expect(inspectClaudeExecutable(script, {}, node)).resolves.toMatchObject({
      status: "available",
      executable: script,
    });
    await expect(readFile(marker, "utf8")).resolves.toBe("used");
  });
  it("reports absent CLI with the exact install guidance", async () => {
    await expect(inspectClaudeExecutable("claude", { PATH: "/missing" })).resolves.toEqual({
      status: "unavailable",
      detail:
        "Install Claude Code from https://code.claude.com/docs/en/setup. Opensteer finds it within a minute; if it doesn't, restart Opensteer.",
    });
  });
  it("distinguishes an unsupported installed version from absence", async () => {
    const { executable } = await cli("1.0.0");
    const result = await inspectClaudeExecutable(executable, {});
    expect(result.status).toBe("unsupported");
    expect(result.detail).toContain("1.0.0");
    expect(result.detail).toContain("2.1.294");
  });
  it("rechecks a version manager launcher when its target changes", async () => {
    const { executable } = await cli();
    await writeFile(executable, '#!/bin/sh\necho "$CLI_VERSION (Claude Code)"\n');
    expect((await inspectClaudeExecutable(executable, { CLI_VERSION: "1.0.0" })).status).toBe(
      "unsupported",
    );
    expect(await inspectClaudeExecutable(executable, { CLI_VERSION: "2.1.295" })).toMatchObject({
      status: "available",
      version: "2.1.295",
    });
  });
  it("returns each symlink caller's live path instead of a cached deleted alias (M4)", async () => {
    const { root, executable } = await cli("2.1.295");
    const aliasOne = join(root, "claude-alias-1");
    const aliasTwo = join(root, "claude-alias-2");
    await symlink(executable, aliasOne);
    await symlink(executable, aliasTwo);

    const first = await inspectClaudeExecutable(aliasOne, {});
    expect(first).toEqual({ status: "available", executable: aliasOne, version: "2.1.295" });
    await unlink(aliasOne);

    const second = await inspectClaudeExecutable(aliasTwo, {});
    expect(second).toEqual({ status: "available", executable: aliasTwo, version: "2.1.295" });
  });

  it("parses npm/pnpm Windows .cmd native and JS shim targets", () => {
    const pnpmCmd = "C:\\Users\\person\\pnpm\\claude.cmd";
    const pnpmTarget =
      "C:\\Users\\person\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const pnpmShimContent = [
      "@ECHO off",
      '@"%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*',
    ].join("\r\n");
    expect(parseWindowsClaudeShimTarget(pnpmCmd, pnpmShimContent)).toBe(pnpmTarget);
    expect(
      resolveClaudeExecutable(
        pnpmCmd,
        {},
        "win32",
        windowsFiles({ path: pnpmCmd, content: pnpmShimContent }, pnpmTarget),
      ),
    ).toBe(pnpmTarget);

    const npmJsCmd = "C:\\Users\\person\\AppData\\Roaming\\npm\\claude.cmd";
    const npmJsTarget =
      "C:\\Users\\person\\AppData\\Roaming\\npm\\custom_pkg\\@anthropic-ai\\claude-code\\cli.mjs";
    const npmJsContent = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '"%_prog%"  "%dp0%\\custom_pkg\\@anthropic-ai\\claude-code\\cli.mjs" %*',
    ].join("\r\n");
    expect(
      resolveClaudeExecutable(
        npmJsCmd,
        {},
        "win32",
        windowsFiles({ path: npmJsCmd, content: npmJsContent }, npmJsTarget),
      ),
    ).toBe(npmJsTarget);
  });

  it("parses Windows .ps1 npm/pnpm shims for both native .exe and JS targets", () => {
    const ps1 = "C:\\Users\\person\\AppData\\Roaming\\npm\\claude.ps1";
    const jsTarget =
      "C:\\Users\\person\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
    const ps1JsContent = [
      "#!/usr/bin/env pwsh",
      "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
      '& "node$exe"  "$basedir/node_modules/@anthropic-ai/claude-code/cli.js" $args',
    ].join("\r\n");
    expect(
      resolveClaudeExecutable(
        ps1,
        {},
        "win32",
        windowsFiles({ path: ps1, content: ps1JsContent }, jsTarget),
      ),
    ).toBe(jsTarget);

    const nativeTarget =
      "C:\\Users\\person\\pnpm\\store\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const ps1NativeContent = [
      "#!/usr/bin/env pwsh",
      '& "$PSScriptRoot\\store\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" $args',
    ].join("\r\n");
    expect(
      resolveClaudeExecutable(
        "C:\\Users\\person\\pnpm\\claude.ps1",
        {},
        "win32",
        windowsFiles(
          { path: "C:\\Users\\person\\pnpm\\claude.ps1", content: ps1NativeContent },
          nativeTarget,
        ),
      ),
    ).toBe(nativeTarget);
  });

  it("resolves Winget-layout Claude executable beside a Windows shim", () => {
    const shim = "C:\\Users\\person\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.cmd";
    const wingetExe =
      "C:\\Users\\person\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe";
    expect(resolveClaudeExecutable(shim, {}, "win32", windowsFiles(shim, wingetExe))).toBe(
      wingetExe,
    );
  });
});
