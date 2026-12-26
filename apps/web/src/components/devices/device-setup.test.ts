import { RunnerIdSchema } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { finishSetupLine, setUpThisDevice, type DeviceSetupPorts } from "./device-setup.js";
import { deviceRemovalCopy } from "./device-page.js";

const access = { browser: true, apps: false, files: true };

function ports(overrides: Partial<DeviceSetupPorts> = {}) {
  const calls: string[] = [];
  const value: DeviceSetupPorts = {
    prepare: async () => {
      calls.push("prepare");
      return {
        runnerId: RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
        publicKeyPem: "public-key",
      };
    },
    remoteAccessMode: async () => "connect",
    mint: async (input) => {
      calls.push(`mint:${JSON.stringify(input.access)}`);
      return { token: "t".repeat(40) };
    },
    setUp: async () => {
      calls.push("setUp");
      return { runnerId: "rnr_1" };
    },
    applyAccess: async (runnerId) => {
      calls.push(`apply:${runnerId}`);
    },
    ...overrides,
  };
  return { calls, value };
}

describe("setting up this computer", () => {
  it("mints with the chosen switches, starts the Runner, and applies device access", async () => {
    const { calls, value } = ports();
    await expect(
      setUpThisDevice(value, { name: "MBP", access, homeName: "Mac mini" }),
    ).resolves.toEqual({ ok: true, runnerId: "rnr_1" });
    expect(calls).toEqual(["prepare", `mint:${JSON.stringify(access)}`, "setUp", "apply:rnr_1"]);
  });

  it("stops before minting when Home's Remote access is off", async () => {
    const { calls, value } = ports({ remoteAccessMode: async () => "off" });
    await expect(
      setUpThisDevice(value, { name: "MBP", access, homeName: "Mac mini" }),
    ).resolves.toEqual({
      ok: false,
      cause: { kind: "use-from-anywhere", homeName: "Mac mini" },
      runnerId: null,
    });
    expect(calls).toEqual([]);
  });

  it("keeps the device it joined when main reports session binding failed", async () => {
    const { value } = ports({
      setUp: async () => ({
        runnerId: "rnr_1",
        sessionState: "bind-failed",
        sessionDetail: "Session is already bound to another device",
      }),
    });
    await expect(
      setUpThisDevice(value, { name: "MBP", access, homeName: "Mac mini" }),
    ).resolves.toEqual({
      ok: false,
      // The binding's own exception text is never shown.
      cause: { kind: "bind", detail: "Couldn’t confirm this computer connected." },
      runnerId: "rnr_1",
    });
  });

  it("skips minting and re-enrolling when this computer is already enrolled", async () => {
    const { calls, value } = ports();
    await expect(
      setUpThisDevice(value, {
        name: "MBP",
        access,

        homeName: "Mac mini",
        enrolledRunnerId: "rnr_existing",
      }),
    ).resolves.toEqual({ ok: true, runnerId: "rnr_existing" });
    expect(calls).toEqual(["apply:rnr_existing"]);
  });

  it("offers Reconnect when an enrolled Mac's background Runner stopped", () => {
    expect(finishSetupLine({ kind: "runner-offline", detail: "Restart limit reached." })).toEqual({
      text: "This computer’s background connection stopped",
      action: "Reconnect",
    });
  });
});

it("says that a Mac's saved passwords go with it, and names none elsewhere", () => {
  const copy = (platform: "macos" | "windows", thisDevice: boolean) =>
    deviceRemovalCopy({
      machine: {
        id: "dev_11111111-1111-4111-8111-111111111111",
        selfRunnerId: RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
        name: "Studio",
        status: "online",
        device: { platform } as NonNullable<MachineSummary["device"]>,
      },
      thisDevice,
      profiles: [],
    }).body;
  for (const thisDevice of [true, false]) {
    expect(copy("macos", thisDevice)).toContain("passwords, cards and iPhone passcodes saved in");
    expect(copy("windows", thisDevice)).not.toContain("passwords");
  }
});

it("warns about browser profile deletion when removing an offline device", () => {
  const machine = {
    id: "dev_11111111-1111-4111-8111-111111111111",
    selfRunnerId: RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
    name: "Travel Mac",
    status: "offline" as const,
    device: null,
  };
  const copy = deviceRemovalCopy({
    machine,
    thisDevice: false,
    profiles: [{ homeRunnerId: machine.selfRunnerId, name: "Work" }],
  });
  expect(copy.body).toContain("browser profile Work and its sign-ins are deleted");
  expect(copy.body).toContain("Travel Mac erases it the next time it connects");
  expect(deviceRemovalCopy({ machine, thisDevice: false, profiles: [] }).body).toContain(
    "Browser profiles kept on it are deleted",
  );
});
