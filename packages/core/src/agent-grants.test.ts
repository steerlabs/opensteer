import { describe, expect, it } from "vitest";
import { DeviceIdSchema } from "./devices.js";
import { BrowserProfileIdSchema } from "./ids.js";
import {
  AgentGrantResourceSchema,
  AgentGrantSchema,
  AgentGrantViewSchema,
  agentGrantAccess,
  excludedBrowsers,
  agentGrantAllows,
  agentGrantAllowsTasks,
  agentGrantHolds,
  agentGrantNarrowed,
  agentGrantWidened,
  agentConnectionWidened,
  deviceApprovalWidened,
  agentGrantResourceKey,
  agentGrantToolFamilies,
  givenResources,
  agentGrantMaxResources,
  chatGrantRefusal,
  chatGrantShape,
  intersectAccountAccess,
  connectedAgentAccessModes,
  connectionAccessModes,
  connectionModeRefusal,
  isAgentGrantCoveringResource,
  minThreadAccessMode,
  type AgentGrant,
  type AgentGrantTarget,
} from "./agent-grants.js";

const profile = "bpr_00000000-0000-4000-8000-000000000001";
const otherProfile = "bpr_00000000-0000-4000-8000-000000000002";

const device = "dev_00000000-0000-4000-8000-0000000000dd";
const serverPlugin = "app_00000000-0000-4000-8000-0000000000ee";
const account = "con_00000000-0000-4000-8000-0000000000ff";

const selected = AgentGrantSchema.parse({
  scope: "selected",
  tasks: false,
  resources: [
    { kind: "browser-profile", profileId: profile },
    {
      kind: "device-thing",
      thing: "app:macos:com.example.app",
      access: "read-write",
      deviceId: device,
      app: { displayName: "Example", bundleId: "com.Example.App", teamId: "ABCDE12345" },
    },
    { kind: "plugin", target: { kind: "installed", pluginId: "gmail" }, access: "read-write" },
    { kind: "plugin", target: { kind: "installed", pluginId: "gmail" }, access: "read-write" },
    { kind: "plugin", target: { kind: "installed", pluginId: serverPlugin }, access: "read" },
    { kind: "browser-profile", profileId: profile },
  ],
});

const app = (overrides: Partial<{ teamId: string | null; bundleId: string }>) =>
  ({
    kind: "device-thing",
    thing: "app:macos:com.example.app",
    deviceId: device,
    app: {
      displayName: "Example",
      bundleId: overrides.bundleId ?? "com.example.app",
      teamId: overrides.teamId === undefined ? "ABCDE12345" : overrides.teamId,
    },
  }) as const satisfies AgentGrantTarget;

describe("agent grants", () => {
  it("refuses a retired local-server selector in the same way as an unknown target kind", () => {
    for (const kind of ["local-server", "unknown-kind"]) {
      expect(
        AgentGrantResourceSchema.safeParse({
          kind: "plugin",
          target: { kind, serverId: "isv_00000000-0000-4000-8000-0000000000ee" },
          access: "read",
        }),
      ).toMatchObject({
        success: false,
      });
    }
  });

  it("canonicalizes: dedupes by identity, keeps the widest plugin access, and sorts", () => {
    expect(selected.scope).toBe("selected");
    if (selected.scope !== "selected") return;
    expect(selected.resources).toHaveLength(4);
    expect(selected.resources.map((resource) => resource.kind)).toEqual([
      "device-thing",
      "browser-profile",
      "plugin",
      "plugin",
    ]);
    expect(
      selected.resources.find(
        (resource) =>
          resource.kind === "plugin" &&
          resource.target.kind === "installed" &&
          resource.target.pluginId === "gmail",
      ),
    ).toMatchObject({ access: "read-write" });
    expect(AgentGrantSchema.parse(selected)).toEqual(selected);
  });

  it("refuses two different statements about one resource instead of merging them", () => {
    const base = { scope: "selected", tasks: false } as const;
    const plugin = (access: "read" | "read-write") => ({
      kind: "plugin",
      target: { kind: "installed", pluginId: "gmail" },
      access,
    });
    expect(
      AgentGrantSchema.safeParse({ ...base, resources: [plugin("read"), plugin("read-write")] })
        .success,
    ).toBe(false);
    const app = (teamId: string | null, deviceId = device) => ({
      kind: "device-thing",
      thing: "app:macos:com.example.app",
      access: "read-write",
      deviceId,
      app: { displayName: "Example", bundleId: "com.example.app", teamId },
    });
    expect(
      AgentGrantSchema.safeParse({ ...base, resources: [app("ABCDE12345"), app(null)] }).success,
    ).toBe(true);
    expect(
      AgentGrantSchema.safeParse({
        ...base,
        resources: [
          app("ABCDE12345"),
          app("ABCDE12345", "dev_00000000-0000-4000-8000-0000000000de"),
        ],
      }).success,
    ).toBe(true);
  });

  it("treats a changed signer or Device on the same approval as a withdrawal", () => {
    if (selected.scope !== "selected") throw new Error("selected");
    const resigned = AgentGrantSchema.parse({
      ...selected,
      resources: selected.resources.map((resource) =>
        resource.kind === "device-thing"
          ? { ...resource, app: { ...resource.app, teamId: "ZZZZZ99999" } }
          : resource,
      ),
    });
    expect(agentGrantNarrowed(selected, resigned)).toBe(true);
  });

  it("bounds the grant and refuses unknown shapes", () => {
    const many = Array.from({ length: agentGrantMaxResources + 1 }, () => ({
      kind: "browser-profile",
      profileId: profile,
    }));
    expect(
      AgentGrantSchema.safeParse({ scope: "selected", tasks: true, resources: many }).success,
    ).toBe(false);
    expect(AgentGrantSchema.safeParse({ scope: "everything", tasks: true }).success).toBe(false);
    expect(AgentGrantSchema.safeParse({ scope: "full" }).success).toBe(false);
    expect(
      AgentGrantSchema.safeParse({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "device-thing",
            thing: "app:macos:com.example.app",
            access: "read-write",
            deviceId: device,
            app: { displayName: "Example", bundleId: "x" },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it.each<[string, AgentGrantTarget, "read" | "read-write" | null]>([
    ["the granted profile", { kind: "browser-profile", profileId: profile }, "read-write"],
    ["another profile", { kind: "browser-profile", profileId: otherProfile }, null],
    [
      "the approved app (bundle id case is not identity)",
      app({ bundleId: "COM.EXAMPLE.APP" }),
      "read-write",
    ],
    ["the app re-signed by another team", app({ teamId: "ZZZZZ99999" }), null],
    ["the app now unsigned", app({ teamId: null }), null],
    ["another device", { ...app({}), deviceId: "other" }, null],
    [
      "the read-write plugin",
      { kind: "plugin", target: { kind: "installed", pluginId: "gmail" } },
      "read-write",
    ],
    [
      "the read-only local server",
      { kind: "plugin", target: { kind: "installed", pluginId: serverPlugin } },
      "read",
    ],
    [
      "an ungranted device account",
      { kind: "device-thing", thing: "calendar", deviceId: device },
      null,
    ],
    [
      "a removed plugin",
      { kind: "plugin", target: { kind: "installed", pluginId: "slack" } },
      null,
    ],
    ["a remote Device", { kind: "device" }, null],
  ])("a selected grant resolves %s", (_name, target, expected) => {
    expect(agentGrantAccess(selected, target)).toBe(expected);
    expect(agentGrantAccess({ scope: "everything" }, target)).toBe("read-write");
  });

  it("checks levels, tasks and tool families", () => {
    const localServer = {
      kind: "plugin",
      target: { kind: "installed", pluginId: serverPlugin },
    } as const;
    expect(agentGrantAllows(selected, localServer, "read")).toBe(true);
    expect(agentGrantAllows(selected, localServer, "read-write")).toBe(false);
    expect(agentGrantAllowsTasks(selected)).toBe(false);
    expect(agentGrantAllowsTasks({ scope: "everything" })).toBe(true);
    expect([...agentGrantToolFamilies(selected)].sort()).toEqual([
      "browser",
      "computer",
      "plugins",
    ]);
    expect([...agentGrantToolFamilies({ scope: "selected", tasks: true, resources: [] })]).toEqual([
      "tasks",
    ]);
    // A phone's own Calendar is called as a plugin is; only its screen takes computer tools.
    const families = (thing: string) => [
      ...agentGrantToolFamilies(
        AgentGrantSchema.parse({
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "device-thing",
              deviceId: "dev_00000000-0000-4000-8000-000000000001",
              thing,
              access: "read",
            },
          ],
        }),
      ),
    ];
    expect(families("calendar")).toEqual(["plugins"]);
    expect(families("screen")).toEqual(["computer"]);
    expect(agentGrantToolFamilies({ scope: "everything" }).has("settings")).toBe(true);
  });

  it("gives nothing by an entry without a tool, which only takes its thing out of something broader", () => {
    const deviceId = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-000000000001");
    const device = { kind: "device", deviceId };
    const plugin = {
      kind: "plugin" as const,
      target: { kind: "installed" as const, pluginId: "app_calendar", deviceId },
    };
    const notes = {
      kind: "device-thing" as const,
      deviceId,
      thing: "app:macos:com.example.notes" as const,
      app: { displayName: "Notes", bundleId: "com.example.notes", teamId: null },
    };
    const screen = { kind: "device-thing" as const, deviceId, thing: "screen" as const };
    const grant = (...resources: object[]) =>
      AgentGrantSchema.parse({ scope: "selected", tasks: false, resources });
    for (const target of [plugin, notes, screen]) {
      const entry = { ...target, access: "read", tools: [] };
      const excluded = grant(device, entry);
      const whole = grant(device);
      for (const tool of [undefined, { name: "list", readOnly: true }])
        expect(agentGrantAccess(excluded, target, tool)).toBeNull();
      expect(agentGrantAccess(whole, target)).toBe("read-write");
      expect(givenResources(excluded)).toEqual([device]);
      expect(agentGrantToolFamilies(excluded)).toEqual(new Set());
      // Taking it out narrows, and giving it back widens.
      expect(agentGrantNarrowed(whole, excluded)).toBe(true);
      expect(agentGrantWidened(whole, excluded)).toBe(false);
      expect(agentGrantWidened(excluded, whole)).toBe(true);
      expect(agentGrantNarrowed(excluded, whole)).toBe(false);
      expect(agentGrantWidened(excluded, grant(device, { ...entry, tools: ["list"] }))).toBe(true);
      // With nothing broader it is no part of what is given.
      expect(agentGrantWidened(grant(), grant(entry))).toBe(false);
      expect(agentGrantNarrowed(grant(entry), grant())).toBe(false);
    }
  });

  it("treats naming a dedicated browser as new access and keeps the exclusion off the wire", () => {
    const all = { scope: "everything", [excludedBrowsers]: new Set([profile]) } as const;
    const target = {
      kind: "browser-profile",
      profileId: BrowserProfileIdSchema.parse(profile),
    } as const;
    const named = { scope: "selected", tasks: false, resources: [target] } as const;
    expect(agentGrantAccess(all, target)).toBeNull();
    expect(agentGrantHolds(all, target)).toBe(false);
    expect(agentGrantAccess(all, { ...target, profileId: otherProfile })).toBe("read-write");
    expect(agentGrantWidened(all, named)).toBe(true);
    expect(agentGrantNarrowed(named, all)).toBe(true);
    expect(JSON.stringify(all)).toBe('{"scope":"everything"}');
    expect(
      AgentGrantSchema.safeParse({ scope: "everything", excludedBrowsers: [profile] }).success,
    ).toBe(false);
  });

  it("tells a narrowing edit from a widening one", () => {
    const tasksOnly = AgentGrantSchema.parse({ scope: "selected", tasks: true, resources: [] });
    expect(agentGrantNarrowed({ scope: "everything" }, tasksOnly)).toBe(true);
    expect(agentGrantNarrowed(tasksOnly, { scope: "everything" })).toBe(false);
    expect(agentGrantNarrowed(selected, selected)).toBe(false);
    if (selected.scope !== "selected") return;
    const readOnly = AgentGrantSchema.parse({
      ...selected,
      resources: selected.resources.map((resource) =>
        resource.kind === "plugin" ? { ...resource, access: "read" } : resource,
      ),
    });
    expect(agentGrantNarrowed(selected, readOnly)).toBe(true);
    expect(agentGrantNarrowed(readOnly, selected)).toBe(false);
    expect(
      agentGrantNarrowed(selected, { ...selected, resources: selected.resources.slice(1) }),
    ).toBe(true);
  });

  it("takes the minimum of present modes", () => {
    expect(minThreadAccessMode("full-access", "auto", undefined)).toBe("auto");
    expect(minThreadAccessMode(null, "approval-required", "full-access")).toBe("approval-required");
    expect(() => minThreadAccessMode(null)).toThrow();
  });

  it("lets a connected agent hold Supervised, Auto or Full access, and a chat every mode", () => {
    expect(connectedAgentAccessModes).toEqual(["approval-required", "auto", "full-access"]);
    expect(connectionAccessModes("agent")).toBe(connectedAgentAccessModes);
    expect(connectionAccessModes("chat")).toEqual([
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]);
    for (const mode of connectedAgentAccessModes) {
      expect(connectionModeRefusal("agent", mode)).toBeNull();
      expect(connectionModeRefusal("agent", mode, "task")).toBeNull();
    }
    expect(connectionModeRefusal("chat", "auto-accept-edits")).toBeNull();
    expect(connectionModeRefusal("agent", "auto-accept-edits")).toEqual({
      reason: "connection-mode-unavailable",
      message: "A connected agent can be Supervised, Auto or Full access.",
    });
    expect(connectionModeRefusal("agent", "auto-accept-edits", "task")).toEqual({
      reason: "connection-mode-unavailable",
      message: "A connected agent’s tasks can be Supervised, Auto or Full access.",
    });
  });
});

describe("covering resources", () => {
  const mac = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000a1");
  const otherMac = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000a2");
  const phone = DeviceIdSchema.parse("dev_00000000-0000-4000-8000-0000000000b1");
  const grant = (...resources: unknown[]) =>
    AgentGrantSchema.parse({ scope: "selected", tasks: false, resources });
  const macApp = (deviceId: string) =>
    ({
      kind: "device-thing",
      thing: "app:macos:com.example.app",
      access: "read-write",
      deviceId,
      app: { displayName: "Example", bundleId: "com.example.app", teamId: "ABCDE12345" },
    }) as const;
  const screen = (deviceId: string) =>
    ({
      kind: "device-thing",
      thing: "screen",
      deviceId,
    }) as const satisfies AgentGrantTarget;
  const wholeMac = grant({ kind: "device", deviceId: mac });
  const macApps = grant({ kind: "device-apps", deviceId: mac });
  const macGuest = grant({ kind: "guest-browser", deviceId: mac });
  const wholePhone = grant({ kind: "device", deviceId: phone });

  it("are keyed by device, deduplicated and bounded like any other", () => {
    expect(agentGrantResourceKey({ kind: "device", deviceId: mac })).toBe(`device:${mac}`);
    expect(agentGrantResourceKey({ kind: "device-apps", deviceId: mac })).toBe(
      `device-apps:${mac}`,
    );
    expect(agentGrantResourceKey({ kind: "guest-browser", deviceId: mac })).toBe(
      `guest-browser:${mac}`,
    );
    expect(grant({ kind: "device", deviceId: mac }, { kind: "device", deviceId: mac })).toEqual(
      wholeMac,
    );
    expect(
      AgentGrantSchema.safeParse({
        scope: "selected",
        tasks: false,
        resources: [{ kind: "device", deviceId: mac, apps: true }],
      }).success,
    ).toBe(false);
    expect(
      AgentGrantSchema.safeParse({
        scope: "selected",
        tasks: false,
        resources: [{ kind: "device-apps", deviceId: "not a device" }],
      }).success,
    ).toBe(false);
    expect(
      AgentGrantSchema.safeParse({
        scope: "selected",
        tasks: false,
        resources: Array.from({ length: agentGrantMaxResources + 1 }, (_, index) => ({
          kind: "guest-browser",
          deviceId: `dev_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        })),
      }).success,
    ).toBe(false);
    expect(isAgentGrantCoveringResource({ kind: "device", deviceId: mac })).toBe(true);
    expect(
      isAgentGrantCoveringResource({
        kind: "browser-profile",
        profileId: BrowserProfileIdSchema.parse(profile),
      }),
    ).toBe(false);
  });

  it.each<[string, AgentGrant, AgentGrantTarget, "read-write" | null]>([
    ["a whole Mac: an app approved there", wholeMac, macApp(mac), "read-write"],
    ["a whole Mac: a later approval there", wholeMac, macApp(mac), "read-write"],
    ["a whole Mac: an app on another Mac", wholeMac, macApp(otherMac), null],
    [
      "a whole Mac: its Guest browser",
      wholeMac,
      { kind: "guest-browser", deviceId: mac },
      "read-write",
    ],
    [
      "a whole Mac: another Guest browser",
      wholeMac,
      { kind: "guest-browser", deviceId: otherMac },
      null,
    ],
    ["a whole Mac: a shell to it", wholeMac, { kind: "shell", deviceId: mac }, "read-write"],
    ["a whole Mac: a shell to another", wholeMac, { kind: "shell", deviceId: otherMac }, null],
    ["a whole Mac: files, forwarding, mini-apps", wholeMac, { kind: "device" }, null],
    // A profile, and a data account are covered by name once the Home reads it.
    [
      "a whole Mac: a profile, by itself",
      wholeMac,
      { kind: "browser-profile", profileId: profile },
      null,
    ],
    [
      "a whole Mac: the whole plugin, by itself",
      wholeMac,
      { kind: "plugin", target: { kind: "installed", pluginId: serverPlugin } },
      null,
    ],
    ["all apps: an app approved there", macApps, macApp(mac), "read-write"],
    ["all apps: an app on another Mac", macApps, macApp(otherMac), null],
    ["all apps: a phone screen there", macApps, screen(mac), null],
    ["all apps: its Guest browser", macApps, { kind: "guest-browser", deviceId: mac }, null],
    ["all apps: a shell", macApps, { kind: "shell", deviceId: mac }, null],
    ["Guest: its Guest browser", macGuest, { kind: "guest-browser", deviceId: mac }, "read-write"],
    ["Guest: an app there", macGuest, macApp(mac), null],
    ["Guest: a shell", macGuest, { kind: "shell", deviceId: mac }, null],
    ["a whole phone: its screen", wholePhone, screen(phone), "read-write"],
    ["a whole phone: another phone's screen", wholePhone, screen(mac), null],
  ])("%s", (_name, held, target, expected) => {
    expect(agentGrantAccess(held, target)).toBe(expected);
  });

  it("name the tool families of what they reach", () => {
    expect([...agentGrantToolFamilies(macApps)]).toEqual(["computer"]);
    expect([...agentGrantToolFamilies(macGuest)]).toEqual(["browser"]);
    // What a whole device covers that a tool reaches is in the grant as the Home holds it.
    expect([...agentGrantToolFamilies(wholeMac)]).toEqual([]);
  });

  it("narrow by what they cover: removing or replacing one, but not replacing named things", () => {
    const named = grant(macApp(mac));
    const namedAndWhole = grant(macApp(mac), { kind: "device", deviceId: mac });
    // Named things replaced by what covers them: nothing withdrawn.
    expect(agentGrantNarrowed(named, macApps)).toBe(false);
    expect(agentGrantNarrowed(named, wholeMac)).toBe(false);
    expect(agentGrantNarrowed(macApps, wholeMac)).toBe(false);
    expect(agentGrantNarrowed(macGuest, wholeMac)).toBe(false);
    // A covering resource taken away or made narrower: withdrawn.
    expect(agentGrantNarrowed(wholeMac, macApps)).toBe(true);
    expect(agentGrantNarrowed(macApps, named)).toBe(true);
    expect(agentGrantNarrowed(wholeMac, grant())).toBe(true);
    expect(agentGrantNarrowed(macApps, grant({ kind: "device-apps", deviceId: otherMac }))).toBe(
      true,
    );
    // Named and covering together: removing the covering one narrows; the named one stays.
    expect(agentGrantNarrowed(namedAndWhole, named)).toBe(true);
    expect(agentGrantNarrowed(namedAndWhole, wholeMac)).toBe(false);
    expect(agentGrantHolds(named, AgentGrantResourceSchema.parse(macApp(mac)))).toBe(true);
    // A named app's other terms are still a withdrawal when nothing covers it.
    expect(agentGrantNarrowed(named, grant(macApp(otherMac)))).toBe(true);
    // Everything holds every covering resource; a covering one never holds everything.
    expect(agentGrantNarrowed(wholeMac, { scope: "everything" })).toBe(false);
    expect(agentGrantNarrowed({ scope: "everything" }, wholeMac)).toBe(true);
  });

  it("may be held by a chat only you can message, never by one anyone can", () => {
    expect(chatGrantShape("owner").resources).toEqual(
      expect.arrayContaining(["device", "device-apps", "guest-browser"]),
    );
    expect(chatGrantShape("anyone").resources).toEqual(["plugin"]);
    const chat = AgentGrantSchema.parse({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "device", deviceId: mac }],
    });
    expect(chatGrantRefusal(chatGrantShape("owner"), chat)).toBeNull();
    expect(chatGrantRefusal(chatGrantShape("anyone"), chat)?.reason).toBe("bridge-anyone-grant");
  });

  it("lends a device's files to a chat only you can message, never to one anyone can", () => {
    const chat = (files: string[]) =>
      AgentGrantSchema.parse({ scope: "selected", tasks: true, resources: [], files });
    expect(chatGrantRefusal(chatGrantShape("owner"), chat([mac]))).toBeNull();
    expect(chatGrantRefusal(chatGrantShape("anyone"), chat([mac]))?.reason).toBe(
      "bridge-anyone-grant",
    );
    expect(chatGrantRefusal(chatGrantShape("anyone"), chat([]))).toBeNull();
  });
});

describe("what widens", () => {
  const none = AgentGrantSchema.parse({ scope: "selected", tasks: false, resources: [] });
  const tasksOnly = AgentGrantSchema.parse({ scope: "selected", tasks: true, resources: [] });
  const withProfile = AgentGrantSchema.parse({
    scope: "selected",
    tasks: false,
    resources: [{ kind: "browser-profile", profileId: profile }],
  });
  const readPlugin = AgentGrantSchema.parse({
    scope: "selected",
    tasks: false,
    resources: [
      { kind: "plugin", target: { kind: "installed", pluginId: "gmail" }, access: "read" },
    ],
  });
  const writePlugin = AgentGrantSchema.parse({
    scope: "selected",
    tasks: false,
    resources: [
      { kind: "plugin", target: { kind: "installed", pluginId: "gmail" }, access: "read-write" },
    ],
  });

  it("a grant widens by everything, a resource added or raised, or tasks turned on", () => {
    expect(agentGrantWidened(none, { scope: "everything" })).toBe(true);
    expect(agentGrantWidened(none, withProfile)).toBe(true);
    expect(agentGrantWidened(readPlugin, writePlugin)).toBe(true);
    expect(agentGrantWidened(none, tasksOnly)).toBe(true);
  });

  it("narrowing, keeping and lowering never widen", () => {
    expect(agentGrantWidened({ scope: "everything" }, withProfile)).toBe(false);
    expect(agentGrantWidened(withProfile, none)).toBe(false);
    expect(agentGrantWidened(withProfile, withProfile)).toBe(false);
    expect(agentGrantWidened(writePlugin, readPlugin)).toBe(false);
    expect(agentGrantWidened(tasksOnly, none)).toBe(false);
  });

  it("a connection widens by its grant or a higher access mode", () => {
    const held = { grant: withProfile, accessMode: "approval-required" as const };
    expect(agentConnectionWidened(held, { ...held, accessMode: "full-access" })).toBe(true);
    expect(agentConnectionWidened(held, { ...held, grant: { scope: "everything" } })).toBe(true);
    expect(agentConnectionWidened({ ...held, accessMode: "full-access" }, held)).toBe(false);
    expect(agentConnectionWidened(held, { ...held, grant: none })).toBe(false);
    expect(agentConnectionWidened(held, held)).toBe(false);
  });

  it("a device approval widens when none was in force or its level goes up", () => {
    expect(deviceApprovalWidened(null, "read")).toBe(true);
    expect(deviceApprovalWidened("read", "read-write")).toBe(true);
    expect(deviceApprovalWidened("read", "read")).toBe(false);
    expect(deviceApprovalWidened("read-write", "read")).toBe(false);
  });
});

describe("saved accounts in plugin grants", () => {
  const target = { kind: "installed", pluginId: "calendar" } as const;
  const grant = (accounts?: unknown) =>
    AgentGrantSchema.parse({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "plugin", target, access: "read-write", accounts }],
    });
  const work = { accountId: "acc_work", access: "read" };
  const personal = { accountId: "acc_personal", access: "read-write" };
  it("canonicalizes mixed grants and treats adding future accounts as widening", () => {
    const scoped = grant([work, personal]);
    expect(scoped).toEqual(grant([personal, work]));
    expect(agentGrantNarrowed(grant(), scoped)).toBe(true);
    expect(agentGrantWidened(scoped, grant())).toBe(true);
    expect(agentGrantWidened(scoped, grant([personal]))).toBe(false);
    expect(agentGrantWidened(scoped, grant([{ ...work, access: "read-write" }]))).toBe(true);
    expect(agentGrantAccess(grant([work]), { kind: "plugin", target })).toBe("read");
  });
  it("reads extra account fields from a newer Home without allowing them on writes", () => {
    const future = {
      scope: "selected",
      tasks: true,
      resources: [{ kind: "plugin", target, access: "read", accounts: [{ ...work, hint: "new" }] }],
    };
    expect(AgentGrantViewSchema.parse(future)).toEqual(grant([work]));
    expect(AgentGrantSchema.safeParse(future).success).toBe(false);
  });
  it("rejects ambiguous selections and preserves device-account semantics", () => {
    expect(() => grant([{ ...work, accountId: "Work" }])).toThrow();
    expect(() => grant([{ ...work, accountId: "acc_" }])).toThrow();
    expect(() => grant([work, work])).toThrow();
    expect(() => grant([])).toThrow();
    expect(() =>
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "device-account", integrationConnectionId: account },
            access: "read",
            accounts: [work],
          },
        ],
      }),
    ).toThrow();
  });
});

describe("tools and files a connected agent is limited to", () => {
  const gmail = { kind: "installed", pluginId: "gmail" } as const;
  const id = "dev_00000000-0000-4000-8000-0000000000dd";
  const selected = (resources: unknown[], more: Record<string, unknown> = {}) =>
    AgentGrantSchema.parse({ scope: "selected", tasks: false, resources, ...more });
  const plugin = (more: Record<string, unknown> = {}) => ({
    kind: "plugin",
    target: gmail,
    access: "read-write",
    ...more,
  });

  it("widens when a tool is added or the list goes, and narrows the other way", () => {
    const one = selected([plugin({ tools: ["send"] })]);
    const two = selected([plugin({ tools: ["send", "search"] })]);
    const all = selected([plugin()]);
    expect(agentGrantWidened(one, two)).toBe(true);
    expect(agentGrantWidened(two, all)).toBe(true);
    expect(agentGrantWidened(all, one)).toBe(false);
    expect(agentGrantNarrowed(all, one)).toBe(true);
    expect(agentGrantWidened(one, one)).toBe(false);
  });

  it("counts tools added on one account", () => {
    const account = (tools?: string[]) =>
      selected([
        plugin({
          accounts: [{ accountId: "acc_work", access: "read", ...(tools ? { tools } : {}) }],
        }),
      ]);
    expect(agentGrantWidened(account(["search"]), account())).toBe(true);
    expect(agentGrantWidened(account(), account(["search"]))).toBe(false);
  });

  it("intersects account tools as both limits, never either alone", () => {
    expect(
      intersectAccountAccess(
        [{ accountId: "acc_work", access: "read-write", tools: ["search", "send"] }],
        [{ accountId: "acc_work", access: "read", tools: ["send", "archive"] }],
      ),
    ).toEqual([{ accountId: "acc_work", access: "read", tools: ["send"] }]);
    expect(
      intersectAccountAccess(
        [{ accountId: "acc_work", access: "read" }],
        [{ accountId: "acc_work", access: "read-write", tools: ["send"] }],
      ),
    ).toEqual([{ accountId: "acc_work", access: "read", tools: ["send"] }]);
  });

  it("reaches a device's files by its own list, and nothing else there", () => {
    const files = selected([], { files: [id] });
    expect(agentGrantAccess(files, { kind: "shell", deviceId: id })).toBe("read-write");
    expect(agentGrantAccess(files, { kind: "guest-browser", deviceId: id })).toBeNull();
    expect(agentGrantWidened(selected([]), files)).toBe(true);
    expect(agentGrantNarrowed(files, selected([]))).toBe(true);
    const whole = selected([{ kind: "device", deviceId: id }]);
    expect(agentGrantWidened(files, whole)).toBe(true);
    expect(agentGrantNarrowed(files, whole)).toBe(false);
  });

  it("stores a grant without them exactly as before", () => {
    expect(selected([plugin()])).toEqual({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "plugin", target: gmail, access: "read-write" }],
    });
  });
});
