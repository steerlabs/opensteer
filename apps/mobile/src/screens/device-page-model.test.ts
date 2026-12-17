import { RunnerIdSchema } from "@opensteer/core";
import { withDeviceSwitch as withSwitch } from "@opensteer/client/computers";
import { mockDeviceMachine } from "@opensteer/client/mock";
import type { MachineAccessPolicy, MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  deviceReachChoices,
  deviceRemoval,
  deviceAgents,
  phoneLeaves,
  phoneSignsOut,
} from "./device-page-model.js";

const policy: MachineAccessPolicy = {
  apps: false,
  browser: true,
  commands: false,
  forwarding: false,
  reach: "nobody",
  shares: [{ mode: "read", path: "/Users/alex/Projects" }],
};
const machine = (overrides: Partial<MachineSummary>) =>
  mockDeviceMachine({
    access: { activeSessions: [], ownerReachAvailable: true, policy, revision: 3 },
    allowedModules: ["browser", "integrations", "shell"],
    computerUse: null,
    modules: {
      browser: { checkedAt: null, detail: null, readiness: "ready" },
      integrations: { checkedAt: null, detail: null, readiness: "ready" },
      shell: { checkedAt: null, detail: null, readiness: "ready" },
    },
    name: "MacBook Pro (2)",
    ownership: "mine",
    revocable: true,
    status: "online",
    ...overrides,
  } as MachineSummary);

describe("a device page's Agents section", () => {
  it("shows one switch, what is allowed with Revoke, and what agents ask for first", () => {
    const laptop = deviceAgents(
      machine({
        access: {
          activeSessions: [],
          ownerReachAvailable: true,
          policy: { ...policy, use: true },
          revision: 3,
        },
      }),
    );
    expect(laptop.use).toEqual({
      title: "Let agents use this computer",
      detail: "Agents can use Browser",
      value: true,
    });
    expect(laptop.allowed.map(({ name, revoke }) => [name, revoke])).toEqual([
      ["Browser", { kind: "policy", capability: "browser" }],
    ]);
    expect(laptop.footer).toBe(
      "Not yet: Screen & apps, Files, Run commands (agents ask first) Connected agents also need you to choose this device’s profile or app for them.",
    );
  });

  it("leaves an iPhone's Screen to its own Screen control section, out of the Agents lists", () => {
    const iphone = machine({ device: { form: "phone", platform: "ios" } });
    const view = deviceAgents({
      ...iphone,
      capabilities: [
        ...(iphone.capabilities ?? []),
        {
          id: "iphone-screen",
          name: "Screen",
          allowed: false,
          revocable: false,
          detail: "Not yet: plug this iPhone into Studio Mac",
          state: "unavailable",
          reason: { kind: "setup-required" },
        },
      ],
    });
    expect(view.setUp).toEqual([]);
    expect(view.allowed.map(({ id }) => id)).not.toContain("iphone-screen");
    expect(view.footer ?? "").not.toMatch(/Screen(?! &)/u);
  });

  it("gives the main computer no switch and protects its Files and Run commands", () => {
    const home = deviceAgents(
      machine({
        allowedModules: ["agents", "browser", "integrations", "shell"],
        kind: "home",
        ownership: "deployment",
        revocable: false,
      }),
    );
    expect(home.use).toBeNull();
    expect(home.allowed.find(({ id }) => id === "files")).toMatchObject({
      revoke: null,
      protected: true,
    });
    expect(home.footer).toContain(
      "Files and Run commands on the computer your agents run on are only for agents with full access.",
    );
    expect(home.footer).toContain("Your agents run on this computer, so it can’t be removed.");
  });

  it("uses the same main-computer words for Cloud Computer and self-hosted main computers", () => {
    const home = machine({
      kind: "home",
      ownership: "deployment",
      allowedModules: ["agents", "browser", "shell"],
    });
    for (const homeKind of ["cloud", "server"] as const) {
      const view = deviceAgents(home, { homeKind });
      expect(view.footer).toContain("Your agents run on this computer, so it can’t be removed.");
      expect(view.footer).not.toContain("Mac");
    }
  });

  it("says agents can't use a device whose switch is off, keeping what was allowed", () => {
    const off = deviceAgents(
      machine({
        access: {
          activeSessions: [],
          ownerReachAvailable: true,
          policy: { ...policy, use: false },
          revision: 3,
        },
      }),
    );
    expect(off.use).toMatchObject({ value: false, detail: "Agents can't use this computer" });
    expect(off.allowed.map(({ id }) => id)).toEqual(["browser"]);
  });

  it("changes one switch and keeps everything else, so files off and on restores its folders", () => {
    expect(withSwitch(policy, "apps", true)).toMatchObject({
      commands: false,
      forwarding: false,
      apps: true,
    });
    const on = withSwitch(policy, "files", true);
    expect(on).toMatchObject({
      commands: false,
      forwarding: false,
      shares: policy.shares,
      reach: "owner",
    });
    expect(withSwitch(on, "files", false)).toEqual({ ...on, reach: "nobody" });
    // Already on for every agent in this Opensteer: turning it on again never narrows it.
    expect(withSwitch({ ...on, reach: "deployment" }, "files", true).reach).toBe("deployment");
  });
});

describe("under a device's switches", () => {
  it("offers exactly the Reach values the Host reads, with my agents only where it can", () => {
    expect(deviceReachChoices({ ownerReachAvailable: true }).map(({ value }) => value)).toEqual([
      "nobody",
      "owner",
      "deployment",
    ]);
    expect(deviceReachChoices({ ownerReachAvailable: false }).map(({ value }) => value)).toEqual([
      "nobody",
      "deployment",
    ]);
  });
});

describe("removing a device", () => {
  it("says what removal does here and elsewhere, and never offers it for Home", () => {
    const none = { noun: "iPhone", profiles: [], thisDevice: false };
    expect(deviceRemoval(machine({}), { ...none, thisDevice: true })).toEqual({
      label: "Sign out and remove this iPhone",
      title: "Sign out and remove this iPhone?",
      message: "Agents can no longer use this iPhone. Browser profiles kept here are deleted.",
      confirm: "Sign out and remove",
    });
    expect(deviceRemoval(machine({ status: "offline" }), none)).toEqual({
      label: "Remove",
      title: "Remove MacBook Pro (2)?",
      message:
        "It is signed out and agents can't use it. It finishes the next time it connects. Browser profiles kept on it are deleted.",
      confirm: "Remove",
    });
    // The profiles it holds are named, and an away device erases them when it next connects.
    expect(
      deviceRemoval(
        machine({
          id: "dev_11111111-1111-4111-8111-111111111111",
          selfRunnerId: RunnerIdSchema.parse("rnr_11111111-1111-4111-8111-111111111111"),
          status: "offline",
        }),
        {
          ...none,
          profiles: [
            { homeRunnerId: "rnr_11111111-1111-4111-8111-111111111111", name: "Work" },
            { homeRunnerId: "rnr_other", name: "Personal" },
          ],
        },
      )?.message,
    ).toBe(
      "It is signed out and agents can't use it. It finishes the next time it connects. Its browser profile Work and its sign-ins are deleted. MacBook Pro (2) erases it the next time it connects.",
    );
    expect(deviceRemoval(machine({ kind: "home" }), none)).toBeNull();
  });

  it("explains asleep devices calmly and hides the notice for online or offline ones", async () => {
    const { deviceAsleepDetail } = await import("./device-page-model.js");
    expect(
      deviceAsleepDetail(machine({ asleepSince: "2026-04-12T10:15:00.000Z", status: "offline" })),
    ).toBe("Its tabs and apps wait until it wakes. Agents can’t use it meanwhile.");
    expect(deviceAsleepDetail(machine({ status: "offline" }))).toBeNull();
    expect(
      deviceAsleepDetail(machine({ asleepSince: "2026-04-12T10:15:00.000Z", status: "online" })),
    ).toBeNull();
  });
});

/*
 * Signing this phone out never removes it while its screen control stays on, and removing
 * another phone says what stops on it: its Opensteer app, its screen control, or both.
 */
describe("a phone's way out", () => {
  const app = {
    role: "self" as const,
    runnerId: RunnerIdSchema.parse("rnr_c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1"),
    runnerName: "Pixel 7",
    generation: 1,
    attached: true,
  };
  const helper = {
    ...app,
    role: "screen" as const,
    runnerId: RunnerIdSchema.parse("rnr_cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
  };
  const pixel = (has: { app: boolean; screen: boolean }, status = "online") =>
    ({
      id: helper.runnerId,
      name: "Pixel 7",
      kind: "phone",
      status,
      ownership: "mine",
      revocable: true,
      capabilities: [],
      device: { form: "phone", platform: "android" },
      selfRunnerId: has.app ? app.runnerId : null,
      drivers: [...(has.app ? [app] : []), ...(has.screen ? [helper] : [])],
      phoneDisplay: has.screen ? { setup: { location: "android-usb" }, driver: helper } : null,
    }) as unknown as MachineSummary;
  const here = { noun: "phone", profiles: [], thisDevice: true, deploymentName: "Alex's Mac" };
  const there = { ...here, thisDevice: false };

  it("signs this phone out and keeps it listed while its screen control stays on", () => {
    expect(deviceRemoval(pixel({ app: true, screen: true }), here)).toEqual({
      label: "Sign out",
      title: "Sign out of Opensteer?",
      message:
        "Screen control stays on, so Pixel 7 stays in Alex's Mac with screen control only. Browser profiles kept here are deleted.",
      confirm: "Sign out",
    });
    expect(deviceRemoval(pixel({ app: true, screen: false }), here)).toMatchObject({
      label: "Sign out and remove this phone",
      confirm: "Sign out and remove",
    });
  });

  it("says what removing another phone stops on it", () => {
    const both = deviceRemoval(pixel({ app: true, screen: true }), there)!;
    expect(both).toMatchObject({ label: "Remove phone", title: "Remove Pixel 7?" });
    expect(both.confirm).toBe("Remove phone");
    expect(both.message).toContain("Opensteer app");
    expect(both.message).toContain("screen control");
    expect(both.message).toContain("Browser profiles kept on it are deleted.");

    const screenOnly = deviceRemoval(pixel({ app: false, screen: true }, "offline"), there)!;
    expect(screenOnly.message).toContain("Alex's Mac");
    expect(screenOnly.message).toContain("It finishes the next time it connects.");
    // Only the Opensteer app keeps browser profiles on a phone.
    expect(screenOnly.message).not.toContain("Browser profiles");
  });

  it("says signing out keeps a phone that has screen control", () => {
    expect(phoneSignsOut("iPhone")).toBe(
      "This iPhone is removed from your devices, unless screen control is set up on it.",
    );
  });

  it("says what leaving an Opensteer does to this phone there, known or not", () => {
    expect(phoneLeaves("phone", "Alex's Mac", true)).toBe(
      "Screen control stays on, so this phone stays in Alex's Mac with screen control only. Browser profiles kept on this phone for it are deleted.",
    );
    expect(phoneLeaves("phone", "Alex's Mac", false)).toBe(
      "This phone is removed from Alex's Mac. Browser profiles kept on this phone for it are deleted.",
    );
    expect(phoneLeaves("iPhone", "Work")).toBe(
      "The Opensteer app on this iPhone signs out of Work. If screen control is set up there, the iPhone stays with screen control only. Browser profiles kept on this iPhone for it are deleted.",
    );
  });
});
