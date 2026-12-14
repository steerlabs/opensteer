import { BrowserProfileIdSchema, chatGrantShape, type AgentGrantResource } from "@opensteer/core";
import { MachineSummarySchema, type MachineSummary } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import { agentGrantDevicesView, type AgentGrantDevicesInput } from "./agent-grant-devices.js";
import type { AppOption, BrowserOptions, PluginOption } from "./connected-agent-options.js";
import { agentWords } from "./connected-agents-copy.js";
import { grantFromDraft, type AgentGrantDraft } from "./connected-agent-view.js";

const macId = "rnr_00000000-0000-4000-8000-0000000000a1";
const laptopId = "rnr_00000000-0000-4000-8000-0000000000a2";
const phoneId = "rnr_00000000-0000-4000-8000-0000000000b1";
const goneId = "dev_00000000-0000-4000-8000-0000000000c1";

function machine(id: string, patch: Partial<MachineSummary> = {}): MachineSummary {
  return mockDeviceMachine(
    MachineSummarySchema.parse({
      id,
      kind: "computer",
      name: id,
      ownership: "mine",
      allowedModules: ["browser", "shell"],
      modules: { browser: { checkedAt: null, detail: null, readiness: "ready" } },
      access: null,
      detail: null,
      enrollmentId: null,
      expiresAt: null,
      lastSeenAt: "2026-11-20T11:00:00.000Z",
      revocable: true,
      status: "online",
      ...patch,
    }),
  );
}
const machines = [
  machine(laptopId, { name: "Work laptop" }),
  machine(macId, {
    kind: "home",
    name: "Mac mini",
    ownership: "deployment",
    allowedModules: ["agents", "browser", "shell"],
    revocable: false,
  }),
  machine(phoneId, { kind: "phone", name: "iPhone", allowedModules: [] }),
];
const profile = (n: number, name: string, homeRunnerId: string | null) => ({
  id: `bpr_00000000-0000-4000-8000-00000000000${n}`,
  name,
  resource: {
    kind: "browser-profile" as const,
    profileId: BrowserProfileIdSchema.parse(`bpr_00000000-0000-4000-8000-00000000000${n}`),
  },
  homeRunnerId,
  device: null,
  detail: "Not opened on a device yet",
});
const browser: BrowserOptions = {
  profiles: [
    profile(1, "Personal", macId),
    profile(2, "Work", laptopId),
    profile(3, "Loose", null),
  ],
  homes: [
    { runnerId: macId, name: "Mac mini", online: true, home: true },
    { runnerId: laptopId, name: "Work laptop", online: true, home: false },
  ],
  defaultHome: macId,
};
const app = (n: number, name: string, deviceId = macId): AppOption => ({
  key: `con_00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  name,
  detail: "",
  phone: false,
  iconPng: null,
  resource: {
    kind: "computer-app",
    approvalId: `con_00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
    deviceId: deviceId as never,
    app: { kind: "mac-app", bundleId: `com.example.app${n}`, teamId: null },
  },
});
const apps = [app(1, "Notes"), app(2, "Xcode")];
const calendar: PluginOption = {
  key: "app_device_con_00000000-0000-4000-8000-0000000000ca",
  name: "Calendar",
  detail: "Mac mini",
  target: {
    kind: "device-account",
    integrationConnectionId: "con_00000000-0000-4000-8000-0000000000ca",
  },
  local: true,
  writable: true,
  deviceId: macId,
  mark: null,
};
const photos: PluginOption = {
  ...calendar,
  key: "app_device_con_00000000-0000-4000-8000-0000000000cb",
  name: "Photos",
  target: {
    kind: "device-account",
    integrationConnectionId: "con_00000000-0000-4000-8000-0000000000cb",
  },
  writable: false,
  deviceId: phoneId,
};
const github: PluginOption = {
  key: "installed:plg_github",
  name: "GitHub",
  detail: null,
  target: { kind: "installed", pluginId: "plg_github" },
  local: false,
  writable: true,
  deviceId: null,
  mark: { id: "github", iconRef: null },
};
const stripe: PluginOption = {
  ...github,
  key: "installed:plg_stripe",
  name: "Stripe",
  target: { kind: "installed", pluginId: "plg_stripe" },
  writable: false,
};
const draft = (...resources: unknown[]): AgentGrantDraft => ({
  scope: "selected",
  tasks: false,
  resources: resources as AgentGrantResource[],
  newProfile: null,
});
const view = (input: Partial<AgentGrantDevicesInput> & { draft: AgentGrantDraft }) =>
  agentGrantDevicesView({
    machines,
    browser,
    apps,
    plugins: { options: [calendar, photos, github, stripe], more: false },
    now: new Date("2026-11-20T12:00:00.000Z"),
    ...input,
  });
const device = (result: ReturnType<typeof view>, id: string) =>
  result.devices.find((row) => row.id === id)!;

describe("what a connected agent may use, device first", () => {
  it("lists the Home's computer first and opens it, with each thing under the device it lives on", () => {
    const result = view({ draft: draft() });
    expect(result.devices.map(({ name, kind }) => [name, kind])).toEqual([
      ["Mac mini", "computer"],
      ["Work laptop", "computer"],
      ["iPhone", "phone"],
    ]);
    expect(result.defaultOpen).toEqual([macId]);
    const mini = device(result, macId);
    expect(mini.master?.label).toBe("Everything on this computer");
    // The Home runs on it: everything there is what is there, never a shell to it.
    expect(mini.master?.detail).toBe(agentWords("grant.device.home"));
    expect(mini.master?.detail).not.toContain("can also run commands");
    // Another computer, whole, also lets its tasks at Full access run commands there.
    expect(device(result, laptopId).master?.detail).toBe(agentWords("grant.device.computer"));
    expect(device(result, laptopId).master?.detail).toContain(
      "run commands and read and change files",
    );
    expect(mini.profiles?.rows.map(({ label }) => label)).toEqual(["Personal"]);
    expect(mini.profiles?.guest?.label).toBe("Guest browser");
    expect(mini.profiles?.newProfile?.label).toBe("New dedicated profile");
    expect(mini.apps?.rows?.map(({ label }) => label)).toEqual(["Notes", "Xcode"]);
    expect(mini.apps?.all?.label).toBe("All apps");
    expect(mini.data.map(({ label }) => label)).toEqual(["Calendar"]);
    expect(device(result, laptopId).profiles?.rows.map(({ label }) => label)).toEqual(["Work"]);
    // A phone holds no Guest browser and no apps: its whole self, then its data.
    const phone = device(result, phoneId);
    expect(phone.master?.label).toBe("Everything on this phone");
    expect(phone.master?.detail).toBe("Its screen and its device data.");
    expect(phone.apps).toBeNull();
    expect(phone.profiles).toBeNull();
    expect(phone.data.map(({ label, readOnly }) => [label, readOnly])).toEqual([["Photos", true]]);
    // A profile on no device the list knows is listed apart, never under a guessed one.
    expect(result.unplaced?.profiles.map(({ label }) => label)).toEqual(["Loose"]);
    expect(result.summary).toBe("Nothing is shared yet.");
    expect(result.accounts?.map(({ label }) => label)).toEqual(["GitHub", "Stripe"]);
  });

  it("opens the only device when there is one, and reads apps and plugins as not read yet", () => {
    const result = view({
      draft: draft(),
      machines: [machines[0]!],
      apps: null,
      plugins: null,
    });
    expect(result.defaultOpen).toEqual([laptopId]);
    expect(result.accounts).toBeNull();
    expect(device(result, laptopId).apps?.rows ?? null).toBeNull();
  });

  it("turns each kind of row on and off, keeping every other choice", () => {
    const start = draft({ kind: "browser-profile", profileId: browser.profiles[1]!.id });
    const mini = device(view({ draft: start }), macId);
    const on = (next: AgentGrantDraft) => grantFromDraft(next);
    expect(on(mini.profiles!.rows[0]!.set(true))).toMatchObject({
      resources: expect.arrayContaining([
        { kind: "browser-profile", profileId: browser.profiles[0]!.id },
        { kind: "browser-profile", profileId: browser.profiles[1]!.id },
      ]),
    });
    expect(on(mini.profiles!.guest!.set(true))).toMatchObject({
      resources: expect.arrayContaining([{ kind: "guest-browser", deviceId: macId }]),
    });
    expect(on(mini.apps!.rows![1]!.set(true))).toMatchObject({
      resources: expect.arrayContaining([apps[1]!.resource]),
    });
    expect(on(mini.apps!.all!.set(true))).toMatchObject({
      resources: expect.arrayContaining([{ kind: "device-apps", deviceId: macId }]),
    });
    expect(mini.profiles!.newProfile!.set(true).newProfile).toEqual({ homeRunnerId: macId });
    const laptopNew = device(view({ draft: start }), laptopId).profiles!.newProfile!;
    expect(laptopNew.set(true).newProfile).toEqual({ homeRunnerId: laptopId });
    // Turning one off takes away only it.
    const both = mini.profiles!.rows[0]!.set(true);
    expect(device(view({ draft: both }), macId).profiles!.rows[0]!.set(false)).toEqual(start);
  });

  it("stands one line in for everything on a device, and keeps what it names for when it is off", () => {
    const named = [
      { kind: "browser-profile", profileId: browser.profiles[0]!.id },
      apps[0]!.resource,
    ];
    const whole = { kind: "device", deviceId: macId };
    const result = view({ draft: draft(...named, whole) });
    const mini = device(result, macId);
    expect(mini.master?.on).toBe(true);
    expect(mini.covered).toBe(
      "Included in Everything on Mac mini. Turn it off to choose things one by one.",
    );
    expect(mini.line).toBe("Everything on Mac mini");
    // What it names stays in the grant, and the summary says the device once.
    expect(result.summary).toBe("Shared: Everything on Mac mini");
    const off = mini.master!.set(false);
    expect(grantFromDraft(off)).toEqual(grantFromDraft(draft(...named)));
    const restored = device(view({ draft: off }), macId);
    expect(restored.covered).toBeNull();
    expect(restored.profiles?.rows[0]?.on).toBe(true);
    expect(restored.apps?.rows?.[0]?.on).toBe(true);
  });

  it("stands one line in for the apps under All apps, and says when the computer approves on its own", () => {
    const automatic = machines.map((row) =>
      row.id === macId
        ? { ...row, computerUse: { ...row.computerUse!, appApproval: "automatic" as const } }
        : row,
    );
    const result = view({
      draft: draft(apps[1]!.resource, { kind: "device-apps", deviceId: macId }),
      machines: automatic,
    });
    const mini = device(result, macId);
    expect(mini.apps?.covered).toBe(
      "Included in All apps on Mac mini. Turn it off to choose things one by one.",
    );
    expect(mini.apps?.automatic).toBe(
      "Mac mini approves apps without asking you, so an app approved there later is included at once.",
    );
    expect(result.summary).toBe("Shared: All apps on Mac mini");
    const off = device(
      view({ draft: draft(apps[1]!.resource, { kind: "device-apps", deviceId: macId }) }),
      macId,
    ).apps!.all!.set(false);
    expect(device(view({ draft: off }), macId).apps?.rows?.map(({ on }) => on)).toEqual([
      false,
      true,
    ]);
  });

  it("shares an account at the widest level its owner allows, says Read only where limited, and changes level", () => {
    const result = view({ draft: draft() });
    const [gh, st] = result.accounts!;
    expect([gh!.levels, gh!.readOnly, gh!.detail]).toEqual([["read", "read-write"], false, null]);
    expect([st!.levels, st!.readOnly, st!.detail]).toEqual([["read"], true, "Read only"]);
    const shared = gh!.set(true);
    expect(grantFromDraft(shared)).toMatchObject({
      resources: [{ kind: "plugin", target: github.target, access: "read-write" }],
    });
    const narrowed = view({ draft: shared }).accounts![0]!.setLevel("read");
    expect(grantFromDraft(narrowed)).toMatchObject({
      resources: [{ kind: "plugin", target: github.target, access: "read" }],
    });
    expect(view({ draft: narrowed }).accounts![0]!.level).toBe("read");
    expect(grantFromDraft(st!.set(true))).toMatchObject({
      resources: [{ kind: "plugin", target: stripe.target, access: "read" }],
    });
    expect(view({ draft: narrowed }).accounts![0]!.set(false).resources).toEqual([]);
  });

  it("offers a removed device's covering choice only to take it off, in the Home's words", () => {
    const result = view({
      draft: draft(
        { kind: "device", deviceId: goneId },
        { kind: "device-apps", deviceId: phoneId },
      ),
    });
    expect(result.removed.map(({ label, detail }) => [label, detail])).toEqual([
      ["Everything on a removed device", "This device was removed. It no longer gives anything."],
      [
        "All apps on iPhone",
        "All apps and the Guest browser are given on a computer, not a phone.",
      ],
    ]);
    expect(result.removed[0]!.remove().resources).toEqual([
      { kind: "device-apps", deviceId: phoneId },
    ]);
    // A device still listed but not one a grant may name says the Home's refusal instead.
    const pairing = view({
      draft: draft({ kind: "device", deviceId: laptopId }),
      machines: machines.map((row) => (row.id === laptopId ? { ...row, status: "pending" } : row)),
    });
    expect(pairing.removed.map(({ detail }) => detail)).toEqual([
      "A device in this choice is no longer one of your devices.",
    ]);
  });

  it("offers a chat for anyone only its plugins and their data, and an owner's chat everything", () => {
    const anyone = view({ draft: draft(), chat: chatGrantShape("anyone") });
    expect(
      anyone.devices.map(({ id, master, profiles, apps: listed, data }) => [
        id,
        master,
        profiles,
        listed,
        data.map(({ label }) => label),
      ]),
    ).toEqual([
      [macId, null, null, null, ["Calendar"]],
      [phoneId, null, null, null, ["Photos"]],
    ]);
    expect(anyone.unplaced).toBeNull();
    expect(anyone.accounts?.map(({ label }) => label)).toEqual(["GitHub", "Stripe"]);
    const owner = view({ draft: draft(), chat: chatGrantShape("owner") });
    expect(device(owner, macId).master).not.toBeNull();
    expect(device(owner, macId).apps?.all).not.toBeNull();
  });

  it("sums up what is shared device by device, the named things a covering choice holds not counted twice", () => {
    const result = view({
      draft: {
        ...draft(
          { kind: "device-apps", deviceId: macId },
          apps[0]!.resource,
          { kind: "browser-profile", profileId: browser.profiles[1]!.id },
          { kind: "plugin", target: github.target, access: "read" },
        ),
        tasks: true,
      },
    });
    expect(result.summary).toBe("Shared: All apps on Mac mini · Work profile · 1 plugin · Tasks");
    expect(device(result, laptopId).line).toBe("1 thing chosen");
    expect(device(result, phoneId).line).toBeNull();
  });
});

it("edits an external grant one saved account at a time and only restores future access explicitly", () => {
  const plugins = {
    options: [
      {
        ...github,
        accounts: [
          { id: "acc_p", label: "Personal" },
          { id: "acc_w", label: "Work" },
        ],
      },
    ],
    more: false,
  };
  const row = (current: ReturnType<typeof draft>) =>
    view({ draft: current, plugins }).accounts![0]!;
  const all = row(draft()).set(true);
  const mixed = row(all).accounts![1]!.set("read");
  expect(row(mixed).accounts?.map((a) => a.value)).toEqual(["read-write", "read"]);
  const limited = row(mixed).accounts![0]!.set("off");
  expect(limited.resources).toEqual([
    {
      kind: "plugin",
      target: github.target,
      access: "read",
      accounts: [{ accountId: "acc_w", access: "read" }],
    },
  ]);
  expect(row(limited).resetAccounts!().resources).toEqual([
    { kind: "plugin", target: github.target, access: "read" },
  ]);
  expect(row(limited).accounts![1]!.set("off").resources).toEqual([]);
});
