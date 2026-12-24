import { deviceDefinition, thingKey } from "./device-access-compiler.js";
import { effectiveConnectionGrant, intersectHeldGrants } from "./resource-access.js";
import { reachesAccessTarget } from "./access-target.js";
import type { AccessTarget } from "@opensteer/protocol";
import { it, expect } from "vitest";
import {
  agentGrantAccess,
  agentGrantWidened,
  agentGrantNarrowed,
  AgentGrantSchema,
  allTools,
  readOnlyTools,
  decidePluginAccess,
  deviceThingDecision,
  DeviceIdSchema,
  type AgentGrant,
  type AccessDecision,
  type ToolScope,
} from "@opensteer/core";
import { withoutEndedResource } from "./grant-end.js";

const mac = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-000000000001");
const other = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-000000000002");
const tools = [
  { name: "list", readOnly: true },
  { name: "save", readOnly: false },
  { name: "erase", readOnly: false },
];
const scopes: ToolScope[] = [
  allTools,
  readOnlyTools,
  { kind: "selected", names: ["list", "save"] },
  { kind: "selected", names: [] },
];
const choices: AccessDecision[] = ["allow", "ask", "refuse"];
const presets = ["allow", "ask"] as const;
const rank = { refuse: 0, ask: 1, allow: 2 };
const plugin = (deviceId?: typeof mac) => ({
  kind: "plugin" as const,
  target: { kind: "installed" as const, pluginId: "calendar", deviceId },
});
const screen = { kind: "device-thing", thing: "screen", deviceId: mac } as const;
const selected = (...resources: unknown[]) =>
  AgentGrantSchema.parse({ scope: "selected", tasks: false, resources });
const named = { ...plugin(mac), access: "read-write", tools: ["save"] };
const both = selected(named, { ...plugin(other), access: "read" });
const callers: AgentGrant[] = [
  { scope: "everything" },
  selected(),
  selected({ kind: "device", deviceId: mac }),
  selected({ kind: "device-apps", deviceId: mac }),
  selected({ kind: "guest-browser", deviceId: mac }),
  selected({ ...plugin(), access: "read" }),
  both,
  selected({ ...screen, access: "read" }),
  selected({ kind: "device", deviceId: mac }, named, {
    ...screen,
    access: "read",
    tools: ["list"],
  }),
  selected({ kind: "device", deviceId: mac }, { ...plugin(), access: "read" }),
  selected({ ...plugin(), access: "read" }, named),
];
it("retiring a resource never revives its named grant at the next setup", () => {
  for (const grant of callers) {
    const ended = withoutEndedResource(grant, screen);
    const uninstalled = withoutEndedResource(grant, {
      kind: "plugin",
      deviceId: mac,
      pluginId: "calendar",
    });
    const removed = withoutEndedResource(grant, { kind: "device", deviceId: mac });
    const gone = withoutEndedResource(grant, { kind: "plugin", pluginId: "calendar" });
    const whole =
      grant.scope === "everything" ||
      grant.resources.some((r) => r.kind === "device" && r.deviceId === mac);
    // An exception under a whole device limits it still. Anything else given of the screen is gone.
    expect(agentGrantAccess(ended, screen)).toBe(whole ? agentGrantAccess(grant, screen) : null);
    for (const tool of tools) {
      const level = (held: AgentGrant, target: typeof screen | ReturnType<typeof plugin>) =>
        [null, "read", "read-write"].indexOf(agentGrantAccess(held, target, tool));
      expect(level(ended, screen)).toBeLessThanOrEqual(level(grant, screen));
      expect(level(uninstalled, plugin(mac))).toBeLessThanOrEqual(level(grant, plugin(mac)));
    }
    expect(agentGrantAccess(uninstalled, plugin(mac))).toBe(
      agentGrantAccess(grant, plugin()) ?? (whole ? "read-write" : null),
    );
    expect(agentGrantAccess(uninstalled, plugin(other))).toBe(
      agentGrantAccess(grant, plugin(other)),
    );
    expect(agentGrantAccess(gone, plugin())).toBe(
      grant.scope === "everything" ? "read-write" : null,
    );
    expect(agentGrantAccess(removed, screen)).toBe(
      grant.scope === "everything" ? "read-write" : null,
    );
    if (removed.scope === "selected")
      expect(removed.resources.some((r) => "deviceId" in r && r.deviceId === mac)).toBe(false);
  }
});
it("keeps an exception that narrows for as long as something broader covers it", () => {
  const uninstall = { kind: "plugin", deviceId: mac, pluginId: "calendar" } as const;
  const device = { kind: "device", deviceId: mac };
  const limits = [
    { access: "read" },
    { access: "read-write", tools: ["save"] },
    { access: "read", accounts: [{ accountId: "acc_work", access: "read" }] },
  ];
  for (const limit of limits)
    for (const broader of [device, { ...plugin(), access: "read-write" }]) {
      const grant = selected(broader, { ...plugin(mac), ...limit });
      // The same grant, so nothing of the agent's is ended for it.
      expect(withoutEndedResource(grant, uninstall)).toBe(grant);
    }
  // With nothing broader it was the whole of what was given there.
  expect(withoutEndedResource(both, uninstall)).toEqual(
    selected({ ...plugin(other), access: "read" }),
  );
  // One as wide as what covers it limits nothing.
  expect(
    withoutEndedResource(selected(device, { ...plugin(mac), access: "read-write" }), uninstall),
  ).toEqual(selected(device));
  // One that gave more in one way and less in another keeps only the less.
  expect(withoutEndedResource(selected({ ...plugin(), access: "read" }, named), uninstall)).toEqual(
    selected({ ...plugin(), access: "read" }, { ...plugin(mac), access: "read", tools: ["save"] }),
  );
  // A phone's screen, set up again under the whole phone.
  const phone = selected(device, { ...screen, access: "read" });
  expect(withoutEndedResource(phone, screen)).toBe(phone);
  // Gone altogether, neither comes back under its ID.
  const limited = selected(device, named);
  expect(withoutEndedResource(limited, { kind: "plugin", pluginId: "calendar" })).toEqual(
    selected(device),
  );
  expect(withoutEndedResource(limited, { kind: "device", deviceId: mac })).toEqual(selected());
});
it("reaches no rule of what is taken out of a whole device, nor of an account it was not given", () => {
  const app = { displayName: "Notes", bundleId: "com.example.notes", teamId: null };
  const other = { ...app, bundleId: "com.example.other" };
  const none = { access: "read", tools: [] };
  const grant = selected(
    { kind: "device", deviceId: mac },
    { ...plugin(mac), ...none },
    { ...screen, ...none },
    { kind: "device-thing", deviceId: mac, thing: "app:macos:com.example.notes", app, ...none },
    {
      kind: "plugin",
      target: { kind: "installed", pluginId: "mail" },
      access: "read",
      accounts: [
        { accountId: "acc_given", access: "read" },
        { accountId: "acc_emptied", access: "read", tools: [] },
      ],
    },
  );
  const reaches = (target: AccessTarget) => reachesAccessTarget(grant, target, []);
  const at = (pluginId: string, source: object) =>
    reaches({ kind: "plugin", pluginId, source } as AccessTarget);
  expect(at("calendar", { kind: "device", deviceId: mac })).toBe(false);
  expect(at("calendar", { kind: "plugin" })).toBe(false);
  expect(reaches({ kind: "screen", deviceId: mac })).toBe(false);
  expect(reaches({ kind: "app", deviceId: mac, app })).toBe(false);
  for (const accountId of ["acc_emptied", "acc_unknown"])
    expect(at("mail", { kind: "account", accountId })).toBe(false);

  expect(at("contacts", { kind: "device", deviceId: mac })).toBe(true);
  expect(reaches({ kind: "photos", deviceId: mac })).toBe(true);
  expect(reaches({ kind: "app", deviceId: mac, app: other })).toBe(true);
  for (const kind of ["device", "apps", "files"] as const)
    expect(reaches({ kind, deviceId: mac })).toBe(true);
  expect(at("mail", { kind: "account", accountId: "acc_given" })).toBe(true);
});
it("never lends a computer's files to a chat anyone may speak in", () => {
  const grant = AgentGrantSchema.parse({
    scope: "selected",
    tasks: true,
    resources: [{ ...plugin(), access: "read" }],
    files: [mac],
  });
  const shell = { kind: "shell", deviceId: mac } as const;
  const anyone = effectiveConnectionGrant(grant, "anyone");
  expect(agentGrantAccess(anyone, shell)).toBeNull();
  expect(agentGrantAccess(anyone, plugin())).toBe("read");
  for (const senders of ["owner", null] as const)
    expect(effectiveConnectionGrant(grant, senders)).toBe(grant);
});
it("keeps each tool paired with its own grant on each Mac", () => {
  const grant = callers.at(-1)!;
  expect(tools.map((t) => agentGrantAccess(grant, plugin(mac), t))).toEqual([
    null,
    "read-write",
    null,
  ]);
  expect(tools.map((t) => agentGrantAccess(grant, plugin(other), t))).toEqual(["read", null, null]);
});

it("compares the previous device and installed plugin rules with the migrated decision", () => {
  let checked = 0,
    narrowed = 0,
    widened = 0;
  for (const builtin of [true, false])
    for (const preset of presets)
      for (const off of [true, false])
        for (const choice of builtin ? ["allow" as const] : choices)
          for (const own of [null, ...choices])
            for (const parent of builtin ? [allTools] : scopes)
              for (const local of [null, ...scopes])
                for (const given of [null, ...scopes])
                  for (const unattended of [true, false])
                    for (const tool of tools) {
                      const includes = (scope: ToolScope | null) =>
                        scope !== null &&
                        (scope.kind === "all" ||
                          (scope.kind === "readOnly"
                            ? tool.readOnly
                            : scope.names.includes(tool.name)));
                      const previous =
                        off || choice === "refuse"
                          ? "refuse"
                          : (own ?? (builtin ? preset : choice));
                      const before =
                        !includes(given) ||
                        !includes(local ?? parent) ||
                        (unattended && previous === "ask")
                          ? "refuse"
                          : previous;
                      const migrated =
                        !builtin && !off && preset === "ask" && !own && choice === "allow"
                          ? "allow"
                          : own;
                      const next = decidePluginAccess({
                        device: { off, rules: { preset } },
                        plugin: { decision: choice, tools: parent },
                        own: { decision: migrated, tools: local ?? allTools },
                        given,
                        unattended,
                        tool,
                      }).answer;
                      checked++;
                      if (rank[next] > rank[before]) widened++;
                      if (rank[next] < rank[before]) {
                        if (!local || includes(parent) || builtin)
                          throw new Error("unexpected narrowing");
                        narrowed++;
                      }
                    }
  expect(widened).toBe(0);
  expect({ checked, widened, narrowed }).toEqual({ checked: 31200, widened: 0, narrowed: 360 });
});

it("preserves device choices for desktop apps, phone screens and iPhone data", () => {
  let checked = 0;
  for (const platform of ["macos", "windows", "linux", "ios", "android"])
    for (const preset of presets)
      for (const off of [true, false])
        for (const apps of ["selected", ...choices] as const)
          for (const own of [null, ...choices])
            for (const feature of platform === "ios"
              ? ["screen", "calendar", "location", "photos", "contacts", "reminders"]
              : ["screen"]) {
              const data = feature !== "screen";
              const old = off
                ? "refuse"
                : data
                  ? (own ?? preset)
                  : apps === "refuse"
                    ? "refuse"
                    : (own ??
                      (apps === "selected" ? "refuse" : platform === "macos" ? apps : "ask"));
              expect(
                deviceThingDecision(
                  { off, rules: { preset, apps } },
                  data ? "plugin" : platform === "macos" ? "app" : "shared-input",
                  own,
                ),
              ).toBe(old);
              checked++;
            }
  expect(checked).toBe(640);
});

it("intersects a parent and a child per tool, including global and per-device grants", () => {
  let compared = 0;
  for (const parent of callers)
    for (const child of callers) {
      const held = intersectHeldGrants(child, parent);
      for (const target of [screen, plugin(mac), plugin(other)])
        for (const tool of tools) {
          const left = agentGrantAccess(parent, target, tool),
            right = agentGrantAccess(child, target, tool);
          const before =
            !left || !right ? null : left === "read" || right === "read" ? "read" : "read-write";
          expect(agentGrantAccess(held, target, tool)).toBe(before);
          compared++;
        }
    }
  expect(compared).toBe(callers.length ** 2 * 9);
});

it("round trips every phone feature through its catalog identity", () => {
  for (const [platform, definition] of [
    ["ios", "iphone-screen"],
    ["android", "android-phone"],
    ["ios", "location"],
    ["ios", "photos"],
    ["ios", "calendar"],
    ["ios", "contacts"],
    ["ios", "reminders"],
  ] as const) {
    expect(deviceDefinition(thingKey(definition, null), platform)).toBe(definition);
  }
});

it("adding a tool limit narrows a covering grant and dropping it needs approval", () => {
  const device = { kind: "device", deviceId: mac };
  for (const limit of [named, { ...screen, access: "read" }, { ...plugin(), access: "read" }]) {
    const unrestricted = selected(device);
    const limited = selected(device, limit);
    expect(agentGrantNarrowed(unrestricted, limited)).toBe(true);
    expect(agentGrantWidened(limited, unrestricted)).toBe(true);
    expect(agentGrantNarrowed(limited, limited)).toBe(false);
  }
});

// Recorded AccessAsk answers from 34a9b88393, full-access task, Homes 4 and 1
// of seeds 2026122201 and 2026122202. The two Macs have different presets.
it("preserves the old Home's per-tool answers after moving built-ins to installations", () => {
  for (const [preset, names, answers] of [
    [
      "ask",
      ["create_event", "list_calendars"],
      { list_calendars: "ask", list_events: "refuse", create_event: "ask" },
    ],
    [
      "allow",
      ["list_reminders", "list_reminder_lists"],
      { list_reminders: "allow", create_reminder: "refuse" },
    ],
    [
      "ask",
      ["create_reminder", "delete_reminder", "list_reminders", "list_reminder_lists"],
      { delete_reminder: "ask", update_reminder: "refuse" },
    ],
  ] as const) {
    for (const [name, answer] of Object.entries(answers))
      expect(
        decidePluginAccess({
          device: { off: false, rules: { preset } },
          plugin: { decision: "allow", tools: allTools },
          own: { decision: null, tools: { kind: "selected", names: [...names] } },
          tool: { name, readOnly: name.startsWith("list_") },
          given: allTools,
        }).answer,
      ).toBe(answer);
  }
});
