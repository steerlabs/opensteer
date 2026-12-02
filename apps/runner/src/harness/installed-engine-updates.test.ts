import { describe, expect, it } from "vitest";
import { resolveInstalledEngineInstall } from "./installed-engine-updates.js";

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
