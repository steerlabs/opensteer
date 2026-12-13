import { describe, expect, it, vi } from "vitest";
import type { SignedHelperProcess } from "../signed-helpers/signed-helper.js";
import { readLockedUseStatus, setLockedUseEnabled, type LockedUseProcess } from "./locked-use.js";

const bundledHelperPath = "/Applications/Opensteer.app/Contents/Helpers/Opensteer Computer Use.app";
const teamId = "ABCDE12345";

function signedBundleRun(): SignedHelperProcess {
  return vi.fn(async (file, arguments_) => {
    expect(file).toBe("/usr/bin/codesign");
    if (arguments_[0] !== "-dv") return "";
    const target = arguments_.at(-1) ?? "";
    const identifier = target.includes("Opensteer Locked Use Installer.app")
      ? "com.opensteer.computer-use.locked-use-installer"
      : "com.opensteer.computer-use";
    return `Identifier=${identifier}\nAuthority=Developer ID Application: Opensteer\nTeamIdentifier=${teamId}\nCDHash=abc123\n`;
  });
}

describe("Locked Use installer boundary", () => {
  it("never executes a native installer off macOS or from an unsigned build", async () => {
    const commandRun = vi.fn<LockedUseProcess>();

    await expect(
      readLockedUseStatus({ bundledHelperPath, commandRun, platform: "linux", teamId }),
    ).resolves.toMatchObject({ state: "unavailable" });
    await expect(
      setLockedUseEnabled(
        { bundledHelperPath, commandRun, platform: "darwin", teamId: null },
        true,
      ),
    ).resolves.toMatchObject({ state: "unavailable" });
    expect(commandRun).not.toHaveBeenCalled();
  });

  it("verifies both signed bundles before reading bounded native status", async () => {
    const signatureRun = signedBundleRun();
    const commandRun = vi.fn<LockedUseProcess>(async () => ({
      stderr: "",
      stdout: JSON.stringify({ state: "enabled", detail: "Locked Use is enabled." }),
    }));

    await expect(
      readLockedUseStatus({
        bundledHelperPath,
        commandRun,
        platform: "darwin",
        signatureRun,
        teamId,
      }),
    ).resolves.toEqual({ state: "enabled", detail: "Locked Use is enabled." });

    expect(commandRun).toHaveBeenCalledWith(
      expect.stringContaining("Opensteer Locked Use Installer.app/Contents/MacOS/"),
      ["status"],
      10_000,
    );
    expect(signatureRun).toHaveBeenCalledWith(
      "/usr/bin/codesign",
      expect.arrayContaining([expect.stringContaining("Opensteer Locked Use Installer.app")]),
    );
  });

  it.each([
    [true, "install"],
    [false, "uninstall"],
  ] as const)("maps enabled=%s to the privileged %s command", async (enabled, command) => {
    const commandRun = vi.fn<LockedUseProcess>(async () => ({
      stderr: "",
      stdout: JSON.stringify({
        state: enabled ? "enabled" : "disabled",
        detail: enabled ? "Locked Use is enabled." : "Locked Use is disabled.",
      }),
    }));

    await setLockedUseEnabled(
      {
        bundledHelperPath,
        commandRun,
        platform: "darwin",
        signatureRun: signedBundleRun(),
        teamId,
      },
      enabled,
    );

    expect(commandRun).toHaveBeenCalledWith(expect.any(String), [command], 5 * 60_000);
  });

  it("fails status closed when native output is malformed", async () => {
    const commandRun = vi.fn<LockedUseProcess>(async () => ({ stderr: "", stdout: "not json" }));

    await expect(
      readLockedUseStatus({
        bundledHelperPath,
        commandRun,
        platform: "darwin",
        signatureRun: signedBundleRun(),
        teamId,
      }),
    ).resolves.toMatchObject({
      state: "unavailable",
      detail: "The Locked Use installer returned an unreadable answer.",
    });
  });

  it("rejects a mutating command when the installer writes an error", async () => {
    const commandRun = vi.fn<LockedUseProcess>(async () => ({
      stderr: "authorization was denied",
      stdout: "",
    }));

    await expect(
      setLockedUseEnabled(
        {
          bundledHelperPath,
          commandRun,
          platform: "darwin",
          signatureRun: signedBundleRun(),
          teamId,
        },
        true,
      ),
    ).rejects.toThrow("authorization was denied");
  });
});
