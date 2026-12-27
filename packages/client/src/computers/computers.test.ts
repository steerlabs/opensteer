import { mockIphoneScreenDevice } from "../mock/mock-screen-devices.js";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import type { MachineSummary } from "@opensteer/protocol";

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computerGlyph,
  computerStatus,
  deviceBrowser,
  deviceBrowserDetail,
  deviceElsewhere,
  deviceLendsApps,
  deviceRemovalImpact,
  macRemovalErases,
  isServiceMachine,
  orderDevices,
  phoneNoun,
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

  const ordinary = machine({ name: "Linux workspace" });
  const unchanged =
    "Opensteer removes any browser profiles kept on it. Local copies and saved sign-ins may remain.";
  expect(deviceRemovalImpact(ordinary, [], [])).toBe(unchanged);
  expect(deviceRemovalImpact(ordinary, [], [{ ...environment, runnerId: "another" }])).toBe(
    unchanged,
  );
  expect(deviceRemovalImpact(ordinary, [], [{ kind: "local", runnerId: macId }])).toBe(unchanged);
  expect(deviceRemovalImpact(ordinary, [], [{ ...environment, kind: "main" }])).toBe(unchanged);
  // Only a Mac has saved passwords to lose.
  const mac = machine({ device: { ...ordinary.device!, platform: "macos" } });
  expect(deviceRemovalImpact(mac, [], [])).toBe(`${unchanged} ${macRemovalErases}`);
  expect(deviceRemovalImpact(mac, profiles, [])).toContain(macRemovalErases);
  const missing = { ...ordinary, selfRunnerId: null };
  expect(deviceRemovalImpact(missing, [], [environment])).toBe(unchanged);
});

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

it("draws an Android phone as a phone", () => {
  const pixel = machine({
    kind: "agent-phone",
    allowedModules: ["integrations"],
    modules: { integrations: ready },
    device: { form: "phone", platform: "android" },
    name: "Pixel",
  });
  expect(computerGlyph(pixel)).toBe("phone");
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
      label: "Asleep · seen 3h",
      tone: "offline",
    });
    expect(computerStatus(machine(), now)).toEqual({ label: "Awake", tone: "online" });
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

it("distinguishes a detached phone from an offline driver, and gives neither a browser", () => {
  expect(computerStatus(mockIphoneScreenDevice("detached"))).toMatchObject({
    label: "Not connected",
    tone: "offline",
  });
  expect(computerStatus(mockIphoneScreenDevice("driver-offline"))).toMatchObject({
    label: "Its Mac is offline",
    tone: "offline",
  });
  expect(deviceBrowser(mockIphoneScreenDevice(), [])).toBeNull();
});
