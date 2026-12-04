import { RunnerIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { MockHostClient, mockDeviceMachine } from "@opensteer/client/mock";
import { finishSetupLine, setUpThisDevice, type DeviceSetupPorts } from "./device-setup.js";
import { appliedSetupAccess, deviceSwitchDetail, deviceSwitches } from "./device-access.js";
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
    applyAccess: async (runnerId, chosen) => {
      calls.push(`apply:${runnerId}:${JSON.stringify(chosen)}`);
    },
    bind: async (runnerId) => {
      calls.push(`bind:${runnerId}`);
    },
    ...overrides,
  };
  return { calls, value };
}

describe("setting up this Mac", () => {
  it("mints with the chosen switches, starts the Runner, then binds this session", async () => {
    const { calls, value } = ports();
    await expect(
      setUpThisDevice(value, { name: "MBP", access, devicesAvailable: true, homeName: "Mac mini" }),
    ).resolves.toEqual({ ok: true, runnerId: "rnr_1" });
    expect(calls).toEqual([
      "prepare",
      `mint:${JSON.stringify(access)}`,
      "setUp",
      `apply:rnr_1:${JSON.stringify(access)}`,
      "bind:rnr_1",
    ]);
  });

  it("asks an older Host for the plain enrollment and binds nothing", async () => {
    const { calls, value } = ports();
    await setUpThisDevice(value, {
      name: "MBP",
      access,
      devicesAvailable: false,
      homeName: "Mac mini",
    });
    expect(calls).toEqual(["mint:null", "setUp"]);
  });

  it("stops before minting when Home's Remote access is off", async () => {
    const { calls, value } = ports({ remoteAccessMode: async () => "off" });
    await expect(
      setUpThisDevice(value, { name: "MBP", access, devicesAvailable: true, homeName: "Mac mini" }),
    ).resolves.toEqual({
      ok: false,
      cause: { kind: "use-from-anywhere", homeName: "Mac mini" },
      runnerId: null,
    });
    expect(calls).toEqual([]);
  });

  it("keeps the device it joined when only the binding failed", async () => {
    const { value } = ports({
      bind: async () => {
        throw new Error("Session is already bound to another device");
      },
    });
    await expect(
      setUpThisDevice(value, { name: "MBP", access, devicesAvailable: true, homeName: "Mac mini" }),
    ).resolves.toEqual({
      ok: false,
      // The binding's own exception text is never shown.
      cause: { kind: "bind", detail: "Couldn't confirm this Mac connected." },
      runnerId: "rnr_1",
    });
  });

  it("skips minting and re-enrolling when this Mac is already enrolled", async () => {
    const { calls, value } = ports();
    await expect(
      setUpThisDevice(value, {
        name: "MBP",
        access,
        devicesAvailable: true,
        homeName: "Mac mini",
        enrolledRunnerId: "rnr_existing",
      }),
    ).resolves.toEqual({ ok: true, runnerId: "rnr_existing" });
    expect(calls).toEqual([`apply:rnr_existing:${JSON.stringify(access)}`, "bind:rnr_existing"]);
  });

  it("offers Reconnect when an enrolled Mac's background Runner stopped", () => {
    expect(finishSetupLine({ kind: "runner-offline", detail: "Restart limit reached." })).toEqual({
      text: "This Mac’s background connection stopped",
      action: "Reconnect",
    });
  });
});

describe("access switches", () => {
  const laptop = () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const machine = client
      .getSnapshot()
      .machines.find((entry) => entry.id === "rnr_33333333-3333-4333-8333-333333333333")!;
    client.dispose();
    return machine;
  };

  it("fixes Home's browser, files and agents, and marks a switch waiting on macOS", () => {
    const client = new MockHostClient({ latencyMs: 0 });
    const home = client.getSnapshot().machines.find((entry) => entry.kind === "home")!;
    client.dispose();
    expect(deviceSwitches(home, true).map((item) => [item.capability, item.kind])).toEqual([
      ["browser", "fixed"],
      ["apps", "switch"],
      ["files", "fixed"],
      ["agents", "fixed"],
    ]);
    const mac = laptop();
    const waiting = deviceSwitches(
      {
        ...mac,
        allowedModules: ["browser", "integrations", "shell"],
        fullDiskAccess: false,
        access: { ...mac.access!, policy: { ...mac.access!.policy, apps: true, reach: "owner" } },
      },
      true,
    );
    expect(waiting).toContainEqual({
      capability: "files",
      kind: "switch",
      needsMacos: true,
      on: true,
    });
  });

  it("offers Apps wherever the Host granted integrations, with macOS remedies only on a Mac", () => {
    const { capabilities: _capabilities, ...mac } = laptop();
    const server = mockDeviceMachine({
      ...mac,
      kind: "server",
      allowedModules: ["agents", "integrations", "shell"],
      device: { form: "server", platform: "linux" },
      computerUse: null,
      fullDiskAccess: false,
      access: { ...mac.access!, policy: { ...mac.access!.policy, apps: true, reach: "owner" } },
    });
    const switches = deviceSwitches(server, true);
    expect(switches).toEqual([
      { capability: "apps", kind: "switch", needsMacos: false, on: true },
      { capability: "files", kind: "switch", needsMacos: false, on: true },
      { capability: "agents", kind: "switch", needsMacos: false, on: true },
    ]);
    expect(deviceSwitchDetail(switches[0]!, server, false)).toBe("Apps and tools it hosts");
  });

  it("shows an older Host's Browser, Apps and Agents as always on, keeping only Files a switch", () => {
    const { capabilities: _capabilities, ...laptopFacts } = laptop();
    const mac = mockDeviceMachine({
      ...laptopFacts,
      allowedModules: ["agents", "browser", "integrations", "shell"],
    });
    expect(
      deviceSwitches(mac, false).map((item) => [
        item.capability,
        item.kind === "fixed" ? item.reason : "switch",
      ]),
    ).toEqual([
      ["browser", "older-host"],
      ["apps", "older-host"],
      ["files", "switch"],
      ["agents", "older-host"],
    ]);
  });

  it("reads Ready from what the Host stored, never from choices it couldn't take", () => {
    const mac = laptop();
    const chosen = { browser: true, apps: true, files: true };
    const legacy = {
      ...mac,
      access: {
        ...mac.access!,
        policy: { reach: "nobody" as const, commands: false, forwarding: false, shares: [] },
      },
    };
    // A policy with no Agents switch stored reads as on.
    expect(appliedSetupAccess({ machine: legacy, chosen, devicesAvailable: false })).toEqual({
      browser: true,
      apps: true,
      files: false,
      agents: true,
    });
    expect(appliedSetupAccess({ machine: null, chosen, devicesAvailable: false })).toBeNull();
    expect(appliedSetupAccess({ machine: null, chosen, devicesAvailable: true })).toBe(chosen);
  });
});

it("warns about browser profile deletion when removing an offline device", () => {
  const machine = {
    id: "dev_11111111-1111-4111-8111-111111111111",
    selfRunnerId: RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
    name: "Travel Mac",
    status: "offline" as const,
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
