import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeUpdateChannel, resolveInstalledEngineInstall } from "./installed-engine-updates.js";

describe("resolveInstalledEngineInstall", () => {
  it("resolves official native installers for claude, codex, and cursor on macOS and Linux", () => {
    const claude = resolveInstalledEngineInstall("claude", {
      environment: { HOME: "/Users/test", PATH: "/usr/bin", SECRET_TOKEN: "must-not-leak" },
      platform: "darwin",
    });
    expect(claude.descriptor).toEqual({
      manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      status: "available",
    });
    expect(claude.plan).toMatchObject({
      executable: "/bin/bash",
      manualCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      serializationKey: "install:claude",
    });
    expect(claude.plan?.args[0]).toBe("-lc");
    expect(claude.plan?.args[1]).toContain(
      'curl -fsSL \'https://claude.ai/install.sh\' -o "$tmp" && /bin/bash "$tmp"',
    );
    expect(claude.plan?.environment).toEqual({ HOME: "/Users/test", PATH: "/usr/bin" });
    expect(claude.plan?.environment.SECRET_TOKEN).toBeUndefined();

    const codex = resolveInstalledEngineInstall("codex", { platform: "linux" });
    expect(codex.descriptor.status).toBe("available");
    expect(codex.plan?.executable).toBe("/bin/sh");
    expect(codex.plan?.args[1]).toContain("https://chatgpt.com/codex/install.sh");
    expect(codex.plan?.environment.CODEX_NON_INTERACTIVE).toBe("1");

    const cursor = resolveInstalledEngineInstall("cursor", { platform: "darwin" });
    expect(cursor.descriptor.status).toBe("available");
    expect(cursor.plan?.args[1]).toContain("https://cursor.com/install");
  });

  it("resolves PowerShell installers on Windows for claude and codex, and manual for cursor", () => {
    const claude = resolveInstalledEngineInstall("claude", { platform: "win32" });
    expect(claude.descriptor.status).toBe("available");
    expect(claude.plan?.executable).toBe("powershell.exe");

    const codex = resolveInstalledEngineInstall("codex", { platform: "win32" });
    expect(codex.descriptor.status).toBe("available");
    expect(codex.plan?.executable).toBe("powershell.exe");

    const cursor = resolveInstalledEngineInstall("cursor", { platform: "win32" });
    expect(cursor.descriptor.status).toBe("manual");
    expect(cursor.plan).toBeUndefined();
  });

  it("returns manual for engines without an official non-interactive installer", () => {
    expect(resolveInstalledEngineInstall("grok", { platform: "darwin" })).toEqual({
      descriptor: {
        detail: "Install Grok from its website.",
        status: "manual",
      },
    });
    expect(resolveInstalledEngineInstall("muse", { platform: "linux" })).toEqual({
      descriptor: {
        detail: "Install Muse Code from its website.",
        status: "manual",
      },
    });
  });
});

it("uses Claude's configured channel with the computer's managed drop-ins taking precedence", async () => {
  const root = await mkdtemp(join(tmpdir(), "opensteer-claude-channel-"));
  try {
    const directory = join(root, "ClaudeCode");
    const dropIns = join(directory, "managed-settings.d");
    const env = { ProgramFiles: root, CLAUDE_CONFIG_DIR: root };
    const channel = () => claudeUpdateChannel(env, "win32", new AbortController().signal);
    expect(await channel()).toBe("latest");
    await mkdir(dropIns, { recursive: true });
    await writeFile(join(root, "settings.json"), JSON.stringify({ autoUpdatesChannel: "stable" }));
    expect(await channel()).toBe("stable");
    await writeFile(
      join(directory, "managed-settings.json"),
      JSON.stringify({ autoUpdatesChannel: "latest" }),
    );
    expect(await channel()).toBe("latest");
    await writeFile(
      join(dropIns, "10-base.json"),
      JSON.stringify({ autoUpdatesChannel: "latest" }),
    );
    await writeFile(
      join(dropIns, "20-team.json"),
      JSON.stringify({ autoUpdatesChannel: "stable" }),
    );
    await writeFile(join(dropIns, "30-local.json"), "broken");
    expect(await channel()).toBe("stable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
