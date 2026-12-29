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

const travelMac = {
  id: "dev_11111111-1111-4111-8111-111111111111",
  selfRunnerId: RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
  name: "Travel Mac",
  status: "online",
  device: { form: "laptop", platform: "macos" },
} as const;

it.each([true, false])(
  "warns which work fails when removing a computer (here %s)",
  (thisDevice) => {
    const { body } = deviceRemovalCopy({ machine: travelMac, thisDevice, profiles: [] });
    expect(body).toContain(
      "Even idle tasks may never run again. Adding the computer back won’t restore them.",
    );
    expect(body).toContain("Its waiting and running tasks fail");
    expect(body).toMatch(/automations (will )?pause/i);
    expect(body).not.toContain("can’t run on it again");
  },
);

it.each([true, false])(
  "limits the sign-out warning to Opensteer logins linked to the removed computer (here %s)",
  (thisDevice) => {
    const { body } = deviceRemovalCopy({ machine: travelMac, thisDevice, profiles: [] });
    expect(body).toContain(
      "Once this computer is removed, agents lose access and linked Opensteer sign-ins end.",
    );
    expect(body).not.toMatch(/all (sessions|sign-ins)|signs you out everywhere/i);
  },
);

it.each([true, false])(
  "does not promise erasure when a Mac cannot identify its saved passwords (here %s)",
  (thisDevice) => {
    const machine = { ...travelMac, status: thisDevice ? "online" : "offline" } as const;
    const { body } = deviceRemovalCopy({ machine, thisDevice, profiles: [] });
    expect(body).toMatch(/tries to (erase|delete).*passwords, cards and iPhone passcodes/i);
    expect(body).toContain("other Opensteers");
    expect(body).toMatch(/screen control through this Mac stops/i);
    expect(body).not.toMatch(/check .*Mac/i);
  },
);

it("names the browser profile lost when this computer leaves one Home", () => {
  const { body } = deviceRemovalCopy({
    machine: travelMac,
    thisDevice: true,
    profiles: [
      { name: "Work", homeRunnerId: travelMac.selfRunnerId },
      { name: "Personal", homeRunnerId: "rnr_elsewhere" },
    ],
  });
  expect(body).toContain("browser profile Work and the sign-ins saved in it");
  expect(body).toContain("Local copies may remain until Opensteer restarts.");
  expect(body).not.toContain("Personal");
  expect(body).toContain("Your files stay.");
});

it("warns about saved passwords only on a Mac", () => {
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
    expect(copy("macos", thisDevice)).toContain("saved passwords, cards and iPhone passcodes");
    expect(copy("windows", thisDevice)).not.toContain("passwords");
  }
});

it.each([true, false])(
  "distinguishes immediate removal from cleanup on an offline Mac (named %s)",
  (named) => {
    const { body } = deviceRemovalCopy({
      machine: { ...travelMac, status: "offline" },
      thisDevice: false,
      profiles: named ? [{ homeRunnerId: travelMac.selfRunnerId, name: "Work" }] : [],
    });
    expect(body).not.toMatch(/it finishes|are deleted|erases it|check the Mac/i);
    expect(body).toContain(named ? "browser profile Work" : "browser profiles");
    expect(body).toMatch(/saved sign-ins may remain/i);
    expect(body).toContain("until the Mac reconnects");
    expect(body).toContain("agents lose access");
  },
);

it("does not promise local erasure on a standalone Linux computer", () => {
  const { body } = deviceRemovalCopy({
    machine: { ...travelMac, device: { platform: "linux", form: "server" } },
    thisDevice: false,
    profiles: [{ homeRunnerId: travelMac.selfRunnerId, name: "Work" }],
  });
  expect(body).toContain("Opensteer removes the browser profile Work");
  expect(body).toMatch(/saved sign-ins may remain/i);
  expect(body).not.toMatch(/are deleted|erases|cost money|through this Mac/i);
});
