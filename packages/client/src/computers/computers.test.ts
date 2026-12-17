import { mockIphoneScreenDevice } from "../mock/mock-screen-devices.js";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import type { MachineSummary } from "@opensteer/protocol";

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computerGlyph,
  computerRole,
  computersOverview,
  computerStatus,
  computerUses,
  computerUsesPhrase,
  deviceBrowser,
  deviceBrowserDetail,
  deviceElsewhere,
  deviceLendsApps,
  deviceRemovalImpact,
  isServiceMachine,
  orderDevices,
  phoneNoun,
  type ComputerAppsData,
} from "./computers.js";

afterEach(() => {
  vi.useRealTimers();
});

const macId = "rnr_11111111-1111-4111-8111-111111111111";
const ready = { checkedAt: null, detail: null, readiness: "ready" } as const;

function machine(overrides: Partial<MachineSummary> = {}): MachineSummary {
  const row: MachineSummary = {
    access: null,
    allowedModules: ["integrations", "shell"],
    apps: null,
    computerUse: null,
    detail: null,
    device: null,
    enrollmentId: "ren_fixture",
    expiresAt: null,
    fullDiskAccess: null,
    id: macId,
    lastSeenAt: null,

    modules: {},
    name: "Mac",

    ownership: "mine",
    revocable: true,
    status: "online",
    runtimeVersion: null,

    ...overrides,
  };
  return row.ownership === "deployment" && !row.allowedModules.includes("agents")
    ? row
    : mockDeviceMachine(row);
}

it("limits Linux removal advice to the exact managed Runner, even after a rename", () => {
  const computer = machine({ name: "Build box" });
  const environment = {
    kind: "local",
    connected: true,
    runnerId: macId,
    managedWorkspace: true,
    can: { executeTasks: true },
  } as const;
  const profiles = [{ homeRunnerId: macId, name: "Work" }];
  const online = deviceRemovalImpact(computer, profiles, [environment]);
  expect(online).toContain("browser profile Work");
  expect(online).toContain("doesn’t stop Linux");
  expect(online).toContain("incur charges");
  expect(online).toContain("Settings → Account → Opensteer Cloud Computer");

  // Turning off Agents blocks wake and execution but leaves the machine running.
  const disabled = { ...environment, connected: false, can: { executeTasks: false } };
  expect(deviceRemovalImpact(computer, [], [disabled])).toContain("incur charges");

  // Older Homes only identify a managed workspace when it can wake.
  const sleeping = {
    kind: "local",
    connected: false,
    runnerId: macId,
    can: { executeTasks: false, wakeWorkspace: true },
  } as const;
  expect(deviceRemovalImpact(computer, [], [sleeping])).toContain("incur charges");
  const ordinary = machine({ name: "Linux workspace" });
  const unchanged = "Browser profiles kept on it are deleted.";
  expect(deviceRemovalImpact(ordinary, [], [])).toBe(unchanged);
  expect(deviceRemovalImpact(ordinary, [], [{ ...environment, runnerId: "another" }])).toBe(
    unchanged,
  );
  expect(deviceRemovalImpact(ordinary, [], [{ ...sleeping, connected: true }])).toBe(unchanged);
  expect(deviceRemovalImpact(ordinary, [], [{ ...environment, kind: "main" }])).toBe(unchanged);
  const missing = { ...ordinary, selfRunnerId: null };
  expect(deviceRemovalImpact(missing, [], [environment])).toBe(unchanged);
});

/** One folder open to the owner's agents. */
function reachable(commands = false): NonNullable<MachineSummary["access"]> {
  return {
    activeSessions: [],
    ownerReachAvailable: true,
    policy: {
      commands,
      forwarding: false,
      reach: "owner",
      shares: [{ mode: "read", path: "/Users/person/Projects" }],
    },
    revision: 1,
  };
}

describe("isServiceMachine", () => {
  it("is a machine the Deployment owns that runs no agents, whatever its grant", () => {
    const defaults = ["integrations", "messaging", "shell"] as const;
    const deployment = { ownership: "deployment" } as const;
    expect(isServiceMachine(machine({ allowedModules: [...defaults], ...deployment }))).toBe(true);
    expect(
      isServiceMachine(
        machine({ allowedModules: ["browser", "integrations", "shell"], ...deployment }),
      ),
    ).toBe(true);
    // Every computer a person adds carries messaging, for the conversations its
    // own apps can carry; it is still that person's computer.
    expect(isServiceMachine(machine({ allowedModules: [...defaults] }))).toBe(false);
    expect(isServiceMachine(machine({ allowedModules: [...defaults], ownership: "mine" }))).toBe(
      false,
    );
    // The Mac a Personal Opensteer runs on belongs to the Deployment and runs its agents.
    expect(
      isServiceMachine(
        machine({ allowedModules: ["agents", "browser", "integrations", "shell"], ...deployment }),
      ),
    ).toBe(false);
  });
});

describe("computersOverview", () => {
  const home = machine({
    allowedModules: ["agents", "browser", "integrations", "shell"],
    id: "rnr_home",
    name: "Mac mini",
    ownership: "deployment",
  });
  const service = machine({
    allowedModules: ["integrations", "messaging", "shell"],
    id: "rnr_slack",
    ownership: "deployment",
  });

  it("puts the Mac a Personal Opensteer runs on at the top, never among the others", () => {
    const overview = computersOverview({
      deploymentName: "Mac mini",
      hereId: null,
      machines: [machine({ id: "rnr_laptop" }), home, service],
      publicOrigin: null,
    });

    expect(overview.home).toEqual({ kind: "mac", machine: home, name: "Mac mini" });
    expect(overview.groups.map(({ id, machines }) => [id, machines.map(({ id: m }) => m)])).toEqual(
      [["others", ["rnr_laptop"]]],
    );
    expect(overview.services).toEqual([service]);
  });

  it("names a Personal Opensteer whose Mac has not connected by the Opensteer's name", () => {
    expect(
      computersOverview({
        deploymentName: "Studio",
        hereId: null,
        machines: [],
        publicOrigin: null,
      }).home,
    ).toEqual({ kind: "mac", machine: null, name: "Studio" });
  });
});

describe("what agents can use on a computer", () => {
  const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: "APPLECOMP1" };
  const safari = { bundleId: "com.apple.Safari", displayName: "Safari", teamId: "APPLECOMP1" };
  const definitions = [
    {
      computerApp: {
        accessLabels: { read: "Read only", readWrite: "Read and send" },
        accessLevels: ["read", "read-write"],
        accessSummaries: { read: "Reads.", readWrite: "Reads and sends." },
        operations: [{ effect: "read", name: "query_messages" }],
        platforms: ["darwin"],
      },
      id: "apple-messages",
      name: "Apple Messages",
    },
    {
      computerApp: {
        accessLabels: { read: "Can see", readWrite: "Can see and control" },
        accessLevels: ["read", "read-write"],
        accessSummaries: { read: "Sees.", readWrite: "Sees and controls." },
        kind: "gui",
        operations: [{ effect: "read", name: "observe" }],
        platforms: ["darwin"],
      },
      id: "macos-app",
      name: "Computer use",
    },
  ] as unknown as ComputerAppsData["definitions"];
  const connection = (
    id: string,
    definitionId: string,
    app: typeof notes | null,
    blockedAt: string | null = null,
  ) =>
    ({
      computer: { access: "read", app, blockedAt, policyRevision: null, runnerId: macId },
      definitionId,
      id,
      status: blockedAt ? "paused" : "connected",
    }) as unknown as ComputerAppsData["connections"][number];
  const apps: ComputerAppsData = {
    connections: [
      connection("con_1", "apple-messages", null),
      connection("con_2", "macos-app", notes),
      connection("con_3", "macos-app", safari, "2026-09-21T00:00:00.000Z"),
    ],
    definitions,
  };

  it("names apps that are on, apps agents may operate but not blocked ones, then folders and commands", () => {
    const uses = computerUses(
      machine({ kind: "computer", access: reachable(true), modules: { integrations: ready } }),
      apps,
    );

    expect(uses).toEqual([
      { definitionId: "apple-messages", kind: "app", name: "Apple Messages" },
      { kind: "screen-app", name: "Notes" },
      { count: 1, kind: "folders" },
      { kind: "commands" },
    ]);
    expect(computerUsesPhrase(uses)).toBe("Apple Messages, Notes and 2 more");
    expect(computerUsesPhrase(uses.slice(1))).toBe("Notes, 1 folder and commands");
  });

  it("counts folders only while other computers may reach it", () => {
    const closed = reachable();
    expect(
      computerUses(
        machine({ access: { ...closed, policy: { ...closed.policy, reach: "nobody" } } }),
        null,
      ),
    ).toEqual([]);
  });

  it("says what a computer does for agents, and nothing it cannot know", () => {
    expect(computerRole(machine({ status: "pending" }), [], true)).toBe("waiting");
    expect(
      computerRole(
        machine({ modules: { agents: { checkedAt: null, detail: null, readiness: "ready" } } }),
        [],
        true,
      ),
    ).toBe("works");
    expect(computerRole(machine(), [{ kind: "commands" }], true)).toBe("uses");
    expect(computerRole(machine(), [], true)).toBe("idle");
    // Its browser is lent with no app on: it has shared something.
    const browser = machine({ modules: { browser: ready }, access: reachable() });
    expect(computerRole(browser, [], true)).toBe("uses");
    const closed = {
      ...browser,
      access: { ...browser.access!, policy: { ...browser.access!.policy, browser: false } },
    };
    expect(computerRole(closed, [], true)).toBe("idle");
    // Its apps have not loaded: saying "nothing shared" would be a guess.
    expect(computerRole(machine(), [], false)).toBeNull();
    // A teammate's sharing is theirs, and nobody else is told it.
    expect(computerRole(machine({ ownership: "mine" }), [], true)).toBe("idle");
  });
});

/*
 * A phone in the list fails when it is drawn as a plain computer, when the
 * screen it lends reads as "Nothing shared yet", or when a phone that has
 * lent nothing claims to be used.
 */
describe("an Android phone in the list", () => {
  const pixelId = "rnr_22222222-2222-4222-8222-222222222222";
  const pixel = machine({
    kind: "agent-phone",
    allowedModules: ["integrations"],
    modules: { integrations: ready },
    device: { form: "phone", platform: "android" },
    id: pixelId,
    name: "Pixel",
  });
  const display = {
    computerApp: {
      accessLabels: { read: "Can see", readWrite: "Can see and control" },
      accessLevels: ["read", "read-write"],
      accessSummaries: { read: "Sees.", readWrite: "Sees and operates." },
      kind: "display",
      operations: [{ effect: "read", name: "observe" }],
      platforms: ["android"],
    },
    id: "android-phone",
    name: "Android phone",
  } as unknown as ComputerAppsData["definitions"][number];
  const screen = (status: "connected" | "revoked") =>
    ({
      computer: {
        access: "read-write",
        app: null,
        blockedAt: null,
        policyRevision: null,
        runnerId: pixelId,
      },
      definitionId: "android-phone",
      id: "con_phone",
      status,
    }) as unknown as ComputerAppsData["connections"][number];

  it("is drawn as a phone", () => {
    expect(computerGlyph(pixel)).toBe("phone");
  });

  it("lends agents its screen once access is approved, and nothing before", () => {
    const uses = computerUses(pixel, {
      connections: [screen("connected")],
      definitions: [display],
    });
    expect(uses).toEqual([{ kind: "screen" }]);
    expect(computerUsesPhrase(uses)).toBe("its screen");
    expect(computerRole(pixel, uses, true)).toBe("uses");

    const none = computerUses(pixel, { connections: [screen("revoked")], definitions: [display] });
    expect(none).toEqual([]);
    expect(computerRole(pixel, none, true)).toBe("idle");
  });
});

describe("computerStatus", () => {
  it.each([
    ["needs-update", "Update screen control on Pixel 7."],
    ["updating", "Updating screen control on Pixel 7…"],
    ["update-pending", "Tap Update on Pixel 7."],
  ] as const)("names the installed app for an Android device that is %s", (status, detail) => {
    const android = { form: "phone", platform: "android" } as const;
    expect(
      computerStatus(
        machine({ kind: "agent-phone", detail, device: android, name: "Pixel 7", status }),
      ).label,
    ).toBe(detail);
    expect(
      computerStatus(machine({ device: { ...android, app: "opensteer" }, name: "Pixel 9", status }))
        .label,
    ).toBe("Update Opensteer on Pixel 9.");
  });

  it("counts down a pending computer's code, and dates an absent one", () => {
    const now = new Date("2026-09-13T12:00:00.000Z");

    expect(
      computerStatus(machine({ expiresAt: "2026-09-13T12:07:00.000Z", status: "pending" }), now),
    ).toEqual({
      label: "Code expires in 7 min",
      tone: "waiting",
    });
    expect(
      computerStatus(machine({ expiresAt: "2026-09-13T11:59:00.000Z", status: "pending" }), now)
        .label,
    ).toBe("Code expired");
    expect(
      computerStatus(machine({ lastSeenAt: "2026-09-13T09:00:00.000Z", status: "offline" }), now),
    ).toEqual({
      label: "Offline · seen 3h",
      tone: "offline",
    });
    expect(computerStatus(machine(), now)).toEqual({ label: "Online", tone: "online" });
  });
});

describe("what a device lends besides running agents", () => {
  const phone = (modules: MachineSummary["modules"], status: MachineSummary["status"] = "online") =>
    machine({ allowedModules: ["browser", "integrations"], modules, status });
  const profiles = [{ homeRunnerId: macId }, { homeRunnerId: macId }, { homeRunnerId: null }];

  it("takes apps and the browser from what the device advertises, never its platform", () => {
    expect(deviceLendsApps(phone({ browser: ready }))).toBe(false);
    expect(deviceLendsApps(phone({ browser: ready, integrations: ready }))).toBe(true);
    expect(deviceBrowser(phone({ browser: ready }), profiles)).toEqual({
      kind: "lent",
      profiles: 2,
    });
    // Granted but not advertised: an iPhone whose browser did not qualify.
    expect(deviceBrowser(phone({ integrations: ready }), profiles)).toEqual({
      kind: "not-offered",
    });
    expect(deviceBrowser(machine({ allowedModules: ["shell"] }), profiles)).toBeNull();
  });

  it("names why a browser that is there does not work, and keeps an away device's profiles", () => {
    const broken = {
      checkedAt: null,
      detail: "Update Opensteer on Pixel.",
      readiness: "unavailable",
    } as const;
    expect(deviceBrowser(phone({ browser: broken }), profiles)).toEqual({
      detail: "Update Opensteer on Pixel.",
      kind: "unavailable",
    });
    expect(deviceBrowser(phone({ browser: broken }, "offline"), [])).toEqual({
      kind: "lent",
      profiles: 0,
    });
    expect(
      [0, 1, 3].map((count) => deviceBrowserDetail({ kind: "lent", profiles: count })),
    ).toEqual(["No profiles", "1 profile", "3 profiles"]);
  });

  it("calls a phone by Apple's word only on an iPhone", () => {
    expect([phoneNoun("ios"), phoneNoun("android"), phoneNoun(null)]).toEqual([
      "iPhone",
      "phone",
      "phone",
    ]);
  });
});

describe("a device, as what lives on it names it", () => {
  const miniId = "rnr_22222222-2222-4222-8222-222222222222";
  const phoneId = "rnr_33333333-3333-4333-8333-333333333333";
  const machines = [
    machine({ device: { form: "laptop", platform: "macos" }, name: "MacBook" }),
    machine({
      device: { form: "compact", platform: "macos" },
      id: miniId,
      name: "Mac mini",
      status: "offline",
    }),
  ];

  it("names a device only when it is not the one the reader is at", () => {
    expect(deviceElsewhere(machines, macId, macId)).toBeNull();
    expect(deviceElsewhere(machines, miniId, macId)).toEqual({
      glyph: "compact",
      id: miniId,
      name: "Mac mini",
      online: false,
    });
    // A browser cannot say which computer it is on, so it is at none of them.
    expect(deviceElsewhere(machines, macId, null)?.name).toBe("MacBook");
    expect(deviceElsewhere(machines, null, macId)).toBeNull();
  });

  it("lists the device the reader is at first, then the rest by name whoever is online", () => {
    const devices = [
      { id: miniId, name: "mac mini" },
      { id: phoneId, name: "Tim’s iPhone" },
      { id: macId, name: "MacBook" },
      { id: "rnr_0", name: "Mac 10" },
      { id: "rnr_1", name: "Mac 9" },
    ];
    expect(orderDevices(devices, phoneId).map(({ name }) => name)).toEqual([
      "Tim’s iPhone",
      "Mac 9",
      "Mac 10",
      "mac mini",
      "MacBook",
    ]);
    expect(orderDevices(devices, null)[0]?.name).toBe("Mac 9");
  });
});

it("distinguishes a detached phone from an offline driver and keeps files on the Mac", () => {
  expect(computerStatus(mockIphoneScreenDevice("detached"))).toMatchObject({
    label: "Not connected",
    tone: "offline",
  });
  expect(computerStatus(mockIphoneScreenDevice("driver-offline"))).toMatchObject({
    label: "Its Mac is offline",
    tone: "offline",
  });
  const phone = mockIphoneScreenDevice();
  expect(deviceBrowser(phone, [])).toBeNull();
  expect(
    computerUses(
      {
        ...phone,
        access: {
          ...phone.access!,
          policy: {
            ...phone.access!.policy,
            reach: "owner",
            commands: true,
            shares: [{ path: "/tmp/project", mode: "read" }],
          },
        },
      },
      null,
    ),
  ).toEqual([]);
});
