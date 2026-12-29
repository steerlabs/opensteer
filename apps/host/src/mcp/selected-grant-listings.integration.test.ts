import { Effect } from "effect";
import {
  AppId,
  AppSlug,
  OwnerId,
  VersionId,
  type PluginEngine,
} from "@opensteer/plugin-engine-sdk/core";
import {
  createId,
  DeviceIdSchema,
  OpensteerError,
  TabSchema,
  tabWorkRef,
  type AgentConnectionId,
  type AgentGrant,
  type BrowserProfileId,
  type DeviceId,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  connectionGrantsAsHeld,
  grantedContent,
  PluginAgentStore,
  ungrantedPlaceText,
  type OpensteerStore,
} from "@opensteer/database";
import { AccessAsk } from "../access/access-ask.js";
import { accessView } from "../access/access-view.js";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import { AgentWorkService } from "../agent-work/agent-work-service.js";
import { requireDeviceAccess } from "../administration/device-access.js";
import { BrowserScriptConfinement, BrowserToolHandlers } from "./handlers/browser.js";
import { TabToolHandlers } from "./handlers/tabs.js";
import { AgentPersonTools } from "./handlers/agent-person.js";
import type { TabServicePort } from "../tabs/ports.js";
import { authorizeTabTarget, tabReadAuthority } from "../tabs/tab-authority.js";
import { describeStore, enrollTestRunner } from "@opensteer/database/test-support/store";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { expect, vi } from "vitest";
import {
  AdministrationService,
  type AdministrationDependencies,
} from "../administration/administration-service.js";
import { compositeBackend } from "../plugins/engine-backend.js";
import type { engineAccounts } from "../plugins/engine-accounts.js";
import { PluginToolHandlers } from "./handlers/plugins.js";
import { PluginAuthority } from "../plugins/plugin-authority.js";
import { seedServerPlugin } from "../plugins/plugin-publish.test-support.js";
import type { ConnectionCaller } from "./agent-caller.js";
import { connection, expectUnknownTool, serveMcp } from "./connection-caller.test-support.js";
import { AdministrationToolHandlers } from "./handlers/administration.js";
import { seedDevice, seedDeviceApproval } from "./device-approvals.test-support.js";
import {
  chooseAccess,
  macAppTarget,
  macAppThingId,
  screenTarget,
} from "./device-things.test-support.js";

/** What a connection holding `grant` is, as the caller resolver builds it. */
function selectedCaller(
  userId: UserId,
  connectionId: AgentConnectionId,
  grant: AgentGrant,
): ConnectionCaller {
  return {
    kind: "connection",
    key: `connection:${connectionId}`,
    connectionId,
    grant,
    grantRevision: 1,
    userId,
    accessMode: "full-access",
  };
}

/** Nothing in `output` names any of `hidden`, in any field. */
function names(output: unknown, hidden: readonly string[]) {
  const text = JSON.stringify(output);
  return hidden.filter((value) => text.includes(value));
}

describeStore("a selected grant's listings show only what it names", (it) => {
  it("computer_apps: only granted Macs, apps and phones, also when one Mac's apps are paged", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-computer-apps");
    const [granted, other, phone, otherPhone] = [0, 1, 2, 3].map(() =>
      DeviceIdSchema.parse(createId("device")),
    );
    const installed = [
      { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null },
      { displayName: "Calculator", bundleId: "com.apple.calculator", teamId: null },
      { displayName: "Mail", bundleId: "com.apple.mail", teamId: null },
    ];
    const windows = Array.from({ length: 51 }, (_, index) =>
      TabSchema.parse({
        tabId: `window-${index}`,
        kind: "window",
        title: `Notes ${index}`,
        computer: { computerId: granted, name: "Granted Mac" },
        bundleId: "com.apple.Notes",
        appName: "Notes",
        groupId: null,
        state: "open",
        openedBy: "person",
        usedBy: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    for (const [deviceId, name, kind] of [
      [granted!, "Granted Mac", "computer"],
      [other!, "Hidden Mac", "computer"],
      [phone!, "Granted iPhone", "phone"],
      [otherPhone!, "Hidden Pixel", "phone"],
    ] as const)
      await seedDevice(storeFixture.database, { id: deviceId, ownerUserId: f.userId, name, kind });
    const allow = (deviceId: DeviceId, app: (typeof installed)[number]) =>
      chooseAccess(storeFixture.database, f.userId, { kind: "app", deviceId, app, rule: "allow" });
    await allow(granted!, installed[0]!);
    await allow(granted!, installed[2]!);
    await allow(other!, { displayName: "Safari", bundleId: "com.apple.Safari", teamId: null });
    await chooseAccess(storeFixture.database, f.userId, {
      kind: "screen",
      deviceId: phone!,
      rule: "allow",
    });
    const url = await serveMcp(storeFixture, {
      discoverSources: {
        tabs: { project: async () => ({ tabs: windows, layout: { revision: 0, items: [] } }) },
      },
      computers: {
        machines: [
          { deviceId: granted!, name: "Granted Mac" },
          { deviceId: other!, name: "Hidden Mac" },
        ],
        phones: [
          { deviceId: phone!, name: "Granted iPhone", definitionId: "iphone-screen" },
          { deviceId: otherPhone!, name: "Hidden Pixel", definitionId: "android-phone" },
        ],
        installed,
      },
    });
    const agent = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          { ...macAppTarget(granted!, "com.apple.Notes", "Notes"), access: "read-write" },
          { ...screenTarget(phone!), access: "read-write" },
        ],
      },
    });
    const hidden = [other!, "Hidden Mac", "Safari", "Mail", otherPhone!, "Hidden Pixel"];
    const overview = await agent.client.callTool({ name: "discover", arguments: {} });
    expect(overview.isError, JSON.stringify(overview.content)).not.toBe(true);
    expect(overview.structuredContent).toMatchObject({
      items: [
        { kind: "app", name: "Notes", use: { computerId: granted } },
        { kind: "phone", id: phone },
      ],
    });
    expect(names(overview, hidden)).toEqual([]);

    // One Mac's installed apps, a page at a time: only the granted app, and a total that counts
    // only it, so paging reveals nothing else installed there.
    const pages: unknown[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await agent.client.callTool({
        name: "discover",
        arguments: { id: granted, ...(cursor ? { cursor } : {}) },
      });
      expect(page.isError, JSON.stringify(page.content)).not.toBe(true);
      pages.push(page.structuredContent);
      cursor = (page.structuredContent as { nextCursor: string | null }).nextCursor;
    } while (cursor);
    expect(pages).toEqual([
      expect.objectContaining({
        nextCursor: expect.any(String),
        items: windows.slice(0, 50).map((tab) => expect.objectContaining({ id: tab.tabId })),
      }),
      expect.objectContaining({
        nextCursor: null,
        items: [
          expect.objectContaining({ id: windows[50]!.tabId }),
          expect.objectContaining({ name: "Notes", kind: "app" }),
        ],
      }),
    ]);
    expect(names(pages, [...hidden, "Calculator"])).toEqual([]);
    // A Mac outside the grant reads exactly as one that does not exist.
    const foreign = await agent.client.callTool({
      name: "discover",
      arguments: { id: other },
    });
    const unknownId = DeviceIdSchema.parse(createId("device"));
    const unknown = await agent.client.callTool({
      name: "discover",
      arguments: { id: unknownId },
    });
    expect(JSON.stringify(foreign)).toBe(JSON.stringify(unknown));
    expect(foreign.structuredContent).toMatchObject({ error: { code: "not_found", next: null } });
  });

  it("a covering grant: discover and the tools name what it covers now and nothing else (rule 5)", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-covering");
    const [mac, other, phone] = [0, 1, 2].map(() => DeviceIdSchema.parse(createId("device")));
    for (const [deviceId, name, kind] of [
      [mac!, "Covered Mac", "computer"],
      [other!, "Hidden Mac", "computer"],
      [phone!, "Covered iPhone", "phone"],
    ] as const)
      await seedDevice(storeFixture.database, { id: deviceId, ownerUserId: f.userId, name, kind });
    for (const [deviceId, displayName, bundleId] of [
      [mac!, "Notes", "com.apple.Notes"],
      [mac!, "Mail", "com.apple.mail"],
      [other!, "Safari", "com.apple.Safari"],
    ] as const)
      await chooseAccess(storeFixture.database, f.userId, {
        kind: "app",
        deviceId,
        app: { displayName, bundleId, teamId: null },
        rule: "allow",
      });
    await chooseAccess(storeFixture.database, f.userId, {
      kind: "screen",
      deviceId: phone!,
      rule: "allow",
    });
    const url = await serveMcp(storeFixture, {
      discoverSources: {
        tabs: { project: async () => ({ tabs: [], layout: { revision: 0, items: [] } }) },
      },
      computers: {
        machines: [
          { deviceId: mac!, name: "Covered Mac" },
          { deviceId: other!, name: "Hidden Mac" },
        ],
        phones: [{ deviceId: phone!, name: "Covered iPhone", definitionId: "iphone-screen" }],
      },
    });
    const agent = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "device-apps", deviceId: mac! },
          { kind: "device", deviceId: phone! },
        ],
      },
    });
    // The whole phone grants its built-in features, called through plugin tools.
    // It grants no writable server or installed plugin for plugin_execute.
    const { tools } = await agent.client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(
      [
        "ask_person",
        "computer_use",
        "discover",
        "opensteer_command",
        "opensteer_commands",
        "opensteer_plugin_catalog",
        "opensteer_request_read",
        "opensteer_state",
        "plugin_call",
        "plugin_resources",
        "plugin_resume",
        "show_to_person",
      ].sort(),
    );
    const overview = await agent.client.callTool({ name: "discover", arguments: {} });
    expect(overview.isError, JSON.stringify(overview.content)).not.toBe(true);
    // Every app allowed on the covered Mac (Mail was never named), and the covered phone.
    const { items } = overview.structuredContent as { items: { name?: string }[] };
    expect(items).toHaveLength(3);
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "app", name: "Notes" }),
        expect.objectContaining({ kind: "app", name: "Mail" }),
        expect.objectContaining({ kind: "phone", id: phone }),
      ]),
    );
    expect(names(overview, [other!, "Hidden Mac", "Safari"])).toEqual([]);
    // A Mac it does not cover reads exactly as one that does not exist, in the fixed words.
    const foreign = await agent.client.callTool({ name: "discover", arguments: { id: other } });
    const unknown = await agent.client.callTool({
      name: "discover",
      arguments: { id: DeviceIdSchema.parse(createId("device")) },
    });
    expect(JSON.stringify(foreign)).toBe(JSON.stringify(unknown));
    expect(foreign.structuredContent).toMatchObject({ error: { code: "not_found", next: null } });
  });

  it("a covering grant on a computer: its Guest pages and approved apps, behind that computer's switches", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("guest-covering");
    const { database } = storeFixture;
    const mac = await storeFixture.store.requireSelfDeviceId(f.runnerId);
    const other = DeviceIdSchema.parse(createId("device"));
    await seedDevice(database, { id: other, ownerUserId: f.userId, name: "Other Mac" });
    const connect = async (grant: AgentGrant) => {
      const connections = new (await import("@opensteer/database")).AgentConnectionStore(database);
      const created = await connections.create({
        userId: f.userId,
        label: "Guest",
        clientName: "Guest",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
      });
      await connections.connect(created.id, { accessHash: `hash-${created.id}` });
      return selectedCaller(f.userId, created.id, grant);
    };
    const guestPage = (computerId: string) => ({
      kind: "page" as const,
      url: "https://example.test/",
      guest: true as const,
      computerId: DeviceIdSchema.parse(computerId),
    });
    const may = async (caller: ConnectionCaller, computerId: string) =>
      authorizeTabTarget({ kind: "connection", caller }, guestPage(computerId), database).then(
        () => true,
        () => false,
      );
    const guest = await connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "guest-browser", deviceId: mac }],
    });
    const whole = await connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device", deviceId: mac }],
    });
    const apps = await connect({
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device-apps", deviceId: mac }],
    });
    // An app allowed on that Mac, and one nobody chose there.
    await seedDeviceApproval(database, {
      id: randomUUID(),
      ownerUserId: f.userId,
      deviceId: mac,
      name: "Notes",
      app: { bundleId: "com.apple.Notes", displayName: "Notes" },
    });
    const window = (caller: ConnectionCaller, bundleId: string) =>
      authorizeTabTarget(
        { kind: "connection", caller },
        { kind: "window", computerId: mac, bundleId },
        database,
      ).then(
        () => true,
        () => false,
      );
    const switches = (policy: Partial<typeof machineAccessPolicyDefault>) =>
      database
        .updateTable("devices")
        .set({
          accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, ...policy })}::jsonb`,
        })
        .where("id", "=", mac)
        .execute();
    await switches({ apps: true });
    expect(await may(guest, mac)).toBe(true);
    expect(await may(whole, mac)).toBe(true);
    expect(await may(guest, other)).toBe(false);
    expect(await may(apps, mac)).toBe(false);
    expect(await window(apps, "com.apple.Notes")).toBe(true);
    expect(await window(whole, "com.apple.Notes")).toBe(true);
    expect(await window(guest, "com.apple.Notes")).toBe(false);
    // An app the person never approved there is not reached, whatever the grant covers.
    expect(await window(whole, "com.apple.mail")).toBe(false);
    // Each switch is the last word: off, no grant reaches what it governs on that computer.
    await switches({ apps: true, browser: false });
    expect(await may(guest, mac)).toBe(false);
    expect(await may(whole, mac)).toBe(false);
    expect(await window(apps, "com.apple.Notes")).toBe(true);
    await switches({ apps: false });
    expect(await window(apps, "com.apple.Notes")).toBe(false);
    expect(await window(whole, "com.apple.Notes")).toBe(false);
  });

  it("discover: an app the person refuses reads exactly as one the grant does not name", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-refused-apps");
    const mac = DeviceIdSchema.parse(createId("device"));
    await seedDevice(storeFixture.database, { id: mac, ownerUserId: f.userId, name: "Studio Mac" });
    const choose = (displayName: string, bundleId: string, rule: "allow" | "refuse") =>
      chooseAccess(storeFixture.database, f.userId, {
        kind: "app",
        deviceId: mac,
        app: { displayName, bundleId, teamId: null },
        rule,
      });
    await choose("Notes", "com.apple.Notes", "allow");
    await choose("Mail", "com.apple.mail", "refuse");
    const url = await serveMcp(storeFixture, {
      computers: { machines: [{ deviceId: mac, name: "Studio Mac" }] },
    });
    /** Discover's root, the device and the second app the grant names, written as X. */
    const read = async (grant: AgentGrant, second: string) => {
      const { client } = await connection(storeFixture.store, url, {
        userId: f.userId,
        accessMode: "full-access",
        grant,
      });
      const discover = (args: Record<string, unknown>) =>
        client.callTool({ name: "discover", arguments: args });
      const seen = [
        await discover({}),
        await discover({ id: mac }),
        await discover({ id: macAppThingId(mac, second) }),
      ];
      return JSON.stringify(seen).replaceAll(second.toLowerCase(), "X").replaceAll(second, "X");
    };
    const selected = (...bundleIds: string[]): AgentGrant => ({
      scope: "selected",
      tasks: false,
      resources: bundleIds.map((id) => ({
        ...macAppTarget(mac, id, id === "com.apple.Notes" ? "Notes" : id),
        access: "read-write",
      })),
    });
    const shown = await read(selected("com.apple.Notes", "com.apple.mail"), "com.apple.mail");
    expect(shown).toBe(await read(selected("com.apple.Notes"), "com.example.missing"));
    expect(shown).toContain("Notes");
    expect(shown).not.toMatch(/Mail/u);
    // Everything: the refused app is not there at all; what the person allows is.
    const everything = await read({ scope: "everything" }, "com.apple.mail");
    expect(everything).not.toContain("Mail");
    expect(everything).toContain("Notes");
  });

  it("computer_list and browser_profile_list: only granted Devices and profiles, no shells or sign-in sites", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-administration");
    // The hosting computer's enrollment, as a real Home has it, so the person's whole inventory
    // is listable and only the grant decides what the agent sees.
    await storeFixture.database
      .insertInto("runnerEnrollments")
      .values({
        id: `ren_${randomUUID()}`,
        name: "Hosting computer",
        runnerId: f.runnerId,
        tokenHash: "sha256:listing-home",
        allowedModules: sql`'["agents"]'::jsonb`,
        createdBy: null,
        ownerKind: "deployment",
        ownerUserId: null,
        idempotencyKey: "listing-home",
        requestFingerprint: "sha256:listing-home",
        runnerKind: "main",
        expiresAt: new Date(),
        consumedAt: new Date(),
        createdAt: new Date(),
      })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    await storeFixture.database
      .updateTable("personalRemoteAccess")
      .set({ mode: "private", routeOrigin: "https://personal.mcp.test", generation: 1 })
      .execute();
    const [granted, hidden] = [createId("runner"), createId("runner")];
    for (const [runnerId, name] of [
      [granted, "Granted Mac"],
      [hidden, "Hidden Mac"],
    ] as const)
      await enrollTestRunner(storeFixture.store, {
        createdBy: f.userId,
        environmentId: createId("environment"),
        runnerId,
        runnerKind: "local",
        allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
        modules: { browser: { runtimeId: "browser", wireVersion: 2 } },
        name,
        tokenSuffix: runnerId,
      });
    await storeFixture.database.updateTable("devices").set({ platform: "macos" }).execute();
    const [profile, hiddenProfile] = [createId("browserProfile"), createId("browserProfile")];
    const phoneId = createId("device");
    const deployment = await storeFixture.database
      .selectFrom("deployments")
      .select("id")
      .executeTakeFirstOrThrow();
    await storeFixture.database
      .insertInto("devices")
      .values({
        id: phoneId,
        deploymentId: deployment.id,
        ownerKind: "user",
        ownerUserId: f.userId,
        name: "Shared iPhone",
        kind: "phone",
        platform: "ios",
        form: "phone",
        accessPolicy: sql`${JSON.stringify({ ...machineAccessPolicyDefault, apps: true })}::jsonb`,
        accessPolicyRevision: 1,
        removedAt: null,
      })
      .execute();
    await chooseAccess(storeFixture.database, f.userId, {
      kind: "screen",
      deviceId: phoneId,
      rule: "allow",
    });
    await storeFixture.database
      .insertInto("deviceDrivers")
      .values({
        deviceId: phoneId,
        role: "screen",
        runnerId: hidden,
        generation: 1,
        detachedAt: null,
      })
      .execute();
    // Notes is allowed on the granted Mac, and refused on the hidden one: what the person allows
    // decides what the grant is shown.
    for (const [runnerId, rule] of [
      [granted, "allow"],
      [hidden, "refuse"],
    ] as const)
      await chooseAccess(storeFixture.database, f.userId, {
        kind: "app",
        deviceId: await storeFixture.store.requireSelfDeviceId(runnerId),
        app: { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null },
        rule,
      });
    const grant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        { ...macAppTarget(granted, "com.apple.Notes", "Notes"), access: "read-write" },
        // Granted once, but the person has since refused the app on that Mac.
        { ...macAppTarget(hidden, "com.apple.Notes", "Notes"), access: "read-write" },
        { kind: "browser-profile", profileId: profile },
      ],
    };
    // A shell on every computer: none of them is the selected agent's to see.
    const store = new Proxy(storeFixture.store, {
      get(target, property) {
        if (property === "listActiveShellSessions")
          return async () => [{ id: "shell-session-secret", cwd: "/Users/secret" }];
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const profileRow = (id: BrowserProfileId, name: string) => ({
      id,
      name,
      home: { runnerId: hidden, name: "Hidden Mac", reachable: true },
    });
    const handler = new AdministrationToolHandlers(
      new AdministrationService(
        {
          store,
          runners: {
            asleepSince: () => null,
            agentsStoppedSince: () => null,
            identityForRunner: () => undefined,
            isRunnerConnected: () => true,
            moduleReadiness: () => "ready",
          },
          computerApps: {
            status: () => [],
            screenAttachment: () => null,
            deviceStatus: () => null,
            displayStream: () => null,
          },
          browser: {
            listAgentProfiles: async () => [
              profileRow(profile, "Granted profile"),
              profileRow(hiddenProfile, "Hidden profile"),
            ],
          },
          browserSources: { listState: async () => ({ sites: [{ site: "bank.example" }] }) },
        } as unknown as AdministrationDependencies,
        () => {},
      ),
    );
    const caller = selectedCaller(f.userId, createId("agentConnection"), grant);
    const computers = await handler.computer_list({ caller, input: {}, operationKey: "list" });
    expect(computers.computers.map((computer) => computer.computerId)).toEqual([granted]);
    expect(computers.nextCursor).toBeNull();
    // Nothing about the granted Mac beyond that it exists: drivers, switches, capabilities and
    // sessions are left out rather than reported as empty or unsupported.
    // The granted Mac keeps the default policy, so its "Let agents use this device" switch is off:
    // the listing says so instead of leaving the agent to find out from a refused call.
    expect(computers.computers[0]).toMatchObject({ visibility: "limited", agentsMayUse: false });
    for (const withheld of [
      "sessions",
      "drivers",
      "selfRunnerId",
      "capabilities",
      "hosting",
      "access",
    ])
      expect(computers.computers[0]).not.toHaveProperty(withheld);
    expect(computers.computers[0]).not.toHaveProperty("link");
    expect(
      names(computers, [hidden, "Hidden Mac", f.runnerId, "shell-session-secret", "/Users/secret"]),
    ).toEqual([]);
    const profiles = await handler.browser_profile_list({
      caller,
      input: {},
      operationKey: "profiles",
    });
    expect(profiles).toEqual({
      profiles: [expect.objectContaining({ id: profile, name: "Granted profile" })],
      sites: [],
    });
    // The browser is online but its device is off for agents. Neither switch can be
    // ignored, and the location of a shared profile remains private throughout.
    expect(profiles.profiles[0]?.home).toEqual({ reachable: false });
    for (const browser of [false, true]) {
      const policy = { ...machineAccessPolicyDefault, use: true, browser };
      await storeFixture.database
        .updateTable("devices")
        .set({ accessPolicy: sql`${JSON.stringify(policy)}::jsonb` })
        .where("id", "=", await store.requireSelfDeviceId(hidden))
        .execute();
      const listed = await handler.browser_profile_list({
        caller,
        input: {},
        operationKey: "check",
      });
      expect(listed.profiles[0]?.home).toEqual({ reachable: browser });
    }
    expect(
      names(profiles, [hidden, "Hidden Mac", hiddenProfile, "Hidden profile", "bank.example"]),
    ).toEqual([]);

    const phoneGrant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "browser-profile", profileId: profile },
        { ...screenTarget(phoneId), access: "read-write" },
      ],
    };
    const phoneCaller = selectedCaller(f.userId, createId("agentConnection"), phoneGrant);
    const phoneList = await handler.computer_list({
      caller: phoneCaller,
      input: {},
      operationKey: "phone-list",
    });
    expect(phoneList).toMatchObject({
      nextCursor: null,
      computers: [
        {
          computerId: phoneId,
          phoneDisplay: { driver: null, setup: { location: "driver-mac" } },
        },
      ],
    });
    expect(phoneList.computers).toHaveLength(1);
    expect(names(phoneList, [hidden, "Hidden Mac"])).toEqual([]);

    await storeFixture.database
      .insertInto("browserProfiles")
      .values([
        { id: profile, ownerId: f.userId, homeRunnerId: f.runnerId, name: "Granted profile" },
        { id: hiddenProfile, ownerId: f.userId, homeRunnerId: f.runnerId, name: "Hidden profile" },
      ])
      .execute();
    const tabComputerId = await storeFixture.store.requireSelfDeviceId(f.runnerId);
    const hiddenTab = "hidden-tab-title-and-id";
    const shownTab = TabSchema.parse({
      tabId: "shared-profile-tab",
      title: "Shared page",
      kind: "page",
      computer: { computerId: hidden, name: "Hidden Mac" },
      groupId: null,
      state: "open",
      openedBy: "person",
      usedBy: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      url: "https://example.test/",
      profile: { profileId: profile, name: "Granted profile" },
    });
    const privateTab = TabSchema.parse({
      ...shownTab,
      tabId: hiddenTab,
      title: "Hidden page",
      profile: { profileId: hiddenProfile, name: "Hidden profile" },
    });
    const list: TabServicePort["list"] = async (actor, _input, _mayName, select) => {
      if (actor.kind !== "browser-binding") throw new Error("Expected an agent's direct work");
      const allowed = await tabReadAuthority(actor, storeFixture.database);
      const tabs = [];
      for (const tab of [shownTab, privateTab]) {
        if (
          (await allowed({
            ownerId: f.userId,
            id: tab.tabId,
            kind: "page",
            title: tab.title,
            computerId: tabComputerId,
            profileId: tab.profile!.profileId,
            openedBy: tabWorkRef(actor.owner),
          })) &&
          (!select || select(tab))
        )
          tabs.push(tab);
      }
      return { tabs, groups: [], pinnedTabIds: [], nextCursor: null };
    };
    const tabs = {
      list,
      connectionTab: async (_actor: unknown, id: string) => {
        if (id !== shownTab.tabId)
          throw new OpensteerError({ code: "not_found", message: "Tab not found." });
        return { kind: "page", generation: 1, profileId: profile, openedBy: "person" };
      },
    } as unknown as TabServicePort;
    const agentWork = new AgentWorkService({ store: storeFixture.store, holdMs: 0 });
    const toolErrors: unknown[] = [];
    const url = await serveMcp(storeFixture, {
      onToolError: (error) => toolErrors.push(error),
      administration: handler,
      tabHandlers: new TabToolHandlers(tabs, agentWork),
      browser: new BrowserToolHandlers({
        agentWork,
        tabs: tabs as never,
        scripts: {} as never,
        confinement: new BrowserScriptConfinement(),
        profiles: async () => [
          profileRow(profile, "Granted profile"),
          profileRow(hiddenProfile, "Hidden profile"),
        ],
        requireDevice: async (runnerId) => {
          const deviceId = await storeFixture.store.requireSelfDeviceId(runnerId);
          await requireDeviceAccess(storeFixture.database, deviceId, "browser", false, {
            stopped: true,
          });
          return deviceId;
        },
        issueTicket: async () => {
          throw new Error("A refused call must not open a connection.");
        },
        browserConnectionOrigin: () => "https://personal.mcp.test",
      }),
      agentPerson: new AgentPersonTools({
        tabs,
        store: storeFixture.store,
        agentWork,
        browser: {
          signInTarget: async () => ({
            live: true,
            profileId: hiddenProfile,
            profileName: "Hidden profile",
            computer: { runnerId: hidden, name: "Hidden Mac" },
            tabUrl: "https://bank.example/",
          }),
        } as never,
        logins: {} as never,
      }),
      computers: {
        phones: [
          {
            deviceId: phoneId,
            name: "Shared iPhone",
            definitionId: "iphone-screen",
            state: "unavailable",
            ready: false,
            availability: { state: "unavailable", reason: { kind: "driver-stopped" } },
            setup: {
              location: "driver-mac",
              driverRunnerName: "Hidden Mac",
              driverRunnerId: hidden,
            },
          },
        ],
      },
    });
    const agent = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant: phoneGrant,
    });
    const call = (name: string, args: Record<string, unknown> = {}) =>
      agent.client.callTool({ name, arguments: args });
    const offered = await agent.client.listTools();
    expect(offered.tools.map(({ name }) => name)).not.toContain("tab_open");
    expect(offered.tools.map(({ name }) => name)).not.toContain("tab_close");
    for (const name of ["browser_profile_list", "computer_apps", "computer_list", "tab_list"])
      await expectUnknownTool(agent.client, name);
    const shared = await call("discover");
    expect(shared.isError, toolErrors.map(String).join("\n")).not.toBe(true);
    expect(shared.structuredContent).toMatchObject({
      items: [
        { id: profile, name: "Granted profile", kind: "browser-profile", reachable: true },
        {
          id: phoneId,
          kind: "phone",
          phoneSetup: { location: "driver-mac" },
          reachable: false,
          blocked: {
            code: "computer_stopped",
            message: "Agents are stopped on the Mac connected to Shared iPhone.",
          },
        },
      ],
    });
    const allTabs = await new TabToolHandlers(tabs, agentWork).tab_list({
      caller: selectedCaller(f.userId, agent.id, phoneGrant),
      input: {},
      operationKey: "all-selected-tabs",
    });
    expect(allTabs).toMatchObject({
      tabs: [{ tabId: shownTab.tabId }],
      groups: [],
      nextCursor: null,
    });
    expect(names(allTabs, [hidden, hiddenProfile, hiddenTab, "Hidden Mac"])).toEqual([]);
    const tabsResult = await call("discover", { id: profile });
    expect(tabsResult.isError, toolErrors.map(String).join("\n")).not.toBe(true);
    expect(tabsResult.structuredContent).toMatchObject({
      items: [{ id: shownTab.tabId, kind: "tab", untrusted: true }],
      nextCursor: null,
    });
    const refusals = await Promise.all([
      call("discover", { id: hidden }),
      call("browser_connect", { profileId: hiddenProfile }),
      call("browser_connect", { profileId: profile }),
      call("browser_use", { profileId: hiddenProfile, code: "print(await pages())" }),
      call("browser_use", { profileId: profile, code: "print(await pages())" }),
      call("computer_use", { code: "print(await apps())" }),
      call("saved_login_request", { tabId: hiddenTab, site: "bank.example", reason: "Sign in" }),
      call("card_request", { tabId: hiddenTab, site: "bank.example", reason: "Pay" }),
      call("ask_person", {
        title: "Choose",
        questions: [{ question: "Which one?", multiSelect: true }],
      }),
      call("opensteer_task_list"),
      call("access_request", {
        ask: { kind: "browser-profile", profileId: hiddenProfile },
        reason: "Open a page",
      }),
    ]);
    for (const refusal of refusals) expect(refusal.isError).toBe(true);
    expect(refusals[2]?.structuredContent).toMatchObject({ error: { code: "computer_stopped" } });
    expect(refusals[4]?.structuredContent).toMatchObject({ error: { code: "computer_stopped" } });
    expect(
      names(
        [offered, shared, tabsResult, ...refusals],
        [
          hidden,
          "Hidden Mac",
          granted,
          "Granted Mac",
          f.runnerId,
          "Hosting computer",
          hiddenProfile,
          "Hidden profile",
          hiddenTab,
          "bank.example",
          "shell-session-secret",
          "/Users/secret",
        ],
      ),
    ).toEqual([]);

    await storeFixture.database
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: agent.id })
      .where("id", "=", hiddenProfile)
      .execute();
    for (const scope of [
      { scope: "everything" },
      { scope: "selected", tasks: true, resources: [{ kind: "device", deviceId: tabComputerId }] },
    ] as const) {
      const other = await connection(storeFixture.store, url, {
        userId: f.userId,
        grant: scope,
        accessMode: "full-access",
      });
      const invoke = (name: string, args: Record<string, unknown> = {}) =>
        other.client.callTool({ name, arguments: args });
      const listed = await invoke("discover");
      expect.soft(listed.isError).not.toBe(true);
      expect.soft(JSON.stringify(listed.structuredContent)).toContain(profile);
      expect.soft(names(listed, [hiddenProfile, "Hidden profile", hiddenTab])).toEqual([]);
      for (const name of ["browser_connect", "browser_use", "discover"]) {
        const args = (profileId: string) =>
          name === "discover"
            ? { id: profileId }
            : name === "browser_use"
              ? { profileId, code: "print(await pages())" }
              : { profileId };
        const missing = await invoke(name, args(createId("browserProfile")));
        const excluded = await invoke(name, args(hiddenProfile));
        expect.soft(excluded.structuredContent, name).toEqual(missing.structuredContent);
        expect
          .soft(excluded.structuredContent, name)
          .toMatchObject({ error: { code: "not_found" } });
      }
    }
  });

  it("opensteer_plugin_list: only the local servers the grant names", async ({ storeFixture }) => {
    const f = await storeFixture.startRunFixture("listing-local-servers");
    // A server's tools list under its plugin's own ID.
    const shown = await seedServerPlugin(storeFixture.database, {
      ownerId: f.userId,
      runnerId: f.runnerId,
      name: "Shown server",
    });
    const hidden = `app_${randomUUID()}`;
    const shownPlugin = shown;
    // The registry's inventory as PluginOwnerApi reads it: each published server with the
    // provider its tools are reached by. The handler's grant cut decides what is visible.
    const inventory = [
      { id: shownPlugin, name: "Shown server", provider: `app_server_${shown}` },
      { id: hidden, name: "Hidden server", provider: `app_server_${hidden}` },
    ].map((row) => ({
      ...row,
      namespace: null,
      sandbox: false,
      version: 1,
      hasPage: row.id === shownPlugin,
      server: {
        kind: "attach",
        multiple: true,
        installations: [
          {
            deviceId: DeviceIdSchema.parse(createId("device")),
            name: "Home",
            providerId: row.provider,
            state: "running",
            desiredState: "running",
            lastError: null,
            version: 1,
          },
        ],
      },
    }));
    const owner = {
      agentInventory: async (_userId: string, visible: (pluginId: string) => boolean) =>
        inventory.filter((row) => visible(row.id)),
      engineVersion: async () => undefined,
    };
    const grant: AgentGrant = {
      scope: "selected",
      tasks: true,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: shownPlugin }, access: "read" },
      ],
    };
    const listInstalled = vi.fn(async () => []);
    const plugins = new PluginToolHandlers({
      authority: new PluginAuthority({
        store: storeFixture.store,
        settings: new PluginAgentStore(storeFixture.database),
        owner: async () => f.userId,
      }),
      service: { list: listInstalled, state: () => ({ status: "ready" }) } as never,
      catalog: {} as never,
      localProviders: {
        providers: async () => [
          {
            id: `app_server_${shown}`,
            slug: "shown-server",
            name: "Shown server",
            tools: [],
            version: "fixture",
          },
          {
            id: `app_server_${hidden}`,
            slug: "hidden-server",
            name: "Hidden server",
            tools: [],
            version: "fixture",
          },
        ],
      },
      settings: { settings: async () => [] } as never,
      store: storeFixture.store,
      executions: {} as never,
      owner: () => owner as never,
      exportFiles: () => {
        throw new Error("Unexpected export");
      },
    });
    const url = await serveMcp(storeFixture, { plugins });
    const agent = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant,
    });
    await expectUnknownTool(agent.client, "opensteer_plugin_list");
    const discovered = await agent.client.callTool({ name: "discover", arguments: {} });
    expect(discovered.isError, JSON.stringify(discovered.content)).not.toBe(true);
    expect(discovered.structuredContent).toMatchObject({
      items: [{ id: 'tools["shown-server"]', name: "Shown server", kind: "plugin" }],
      nextCursor: null,
    });
    expect(names(discovered, [hidden, "Hidden server", "hidden-server"])).toEqual([]);
    expect(listInstalled).not.toHaveBeenCalled();
    // A delegated Run resolves its live grant from its binding, just as a tool call does.
    await storeFixture.database
      .updateTable("runs")
      .set({ connectionId: agent.id })
      .where("id", "=", f.runId)
      .execute();
    const key = `run:${f.runId}`;
    const live = await storeFixture.store.admitExecution({
      ownerUserId: f.userId,
      subject: { kind: "binding", bindingId: key },
    });
    const listed = await plugins.list({
      caller: {
        kind: "run",
        userId: f.userId,
        accessMode: "full-access",
        key,
        thread: f.thread,
        claims: {} as never,
        agentConnection: live.agentConnection!,
      },
      input: {},
      operationKey: "local-servers",
    });
    // Device data tools in `local` come from LocalProviders, which cuts by the lineage itself;
    // the registered servers are the plugins.
    expect(listed.plugins).toEqual([expect.objectContaining({ name: "Shown server" })]);
    expect(names(listed.plugins, [hidden, "Hidden server"])).toEqual([]);

    const deviceId = (await storeFixture.store.getSelfDeviceId(f.runnerId))!;
    const computerGrant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device", deviceId }],
    };
    const computer = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant: computerGrant,
    });
    const computerOnly = selectedCaller(f.userId, computer.id, computerGrant);
    const onlyServer = await plugins.list({
      caller: computerOnly,
      input: {},
      operationKey: "server-part",
    });
    expect.soft(onlyServer.plugins).toEqual([]);
    expect
      .soft(onlyServer.local)
      .toEqual([expect.objectContaining({ id: `app_server_${shown}`, name: "Shown server" })]);
    expect(
      await plugins.list({
        caller: computerOnly,
        input: { pluginId: shown },
        operationKey: "server-part-detail",
      }),
    ).toEqual({ plugins: [], local: [], cursor: null });
    await computer.revoke();
    await expect(
      plugins.list({ caller: computerOnly, input: {}, operationKey: "after-revoke" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("plugin listApps: only granted plugins and local servers, with no blocked markers for the rest", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-plugins");
    const url = await serveMcp(storeFixture);
    // A server's tools list under its plugin's own ID.
    const shownServer = await seedServerPlugin(storeFixture.database, {
      ownerId: f.userId,
      runnerId: f.runnerId,
      name: "Shown server",
    });
    await chooseAccess(storeFixture.database, f.userId, {
      kind: "plugin",
      pluginId: shownServer,
      source: {
        kind: "device",
        deviceId: await storeFixture.store.requireSelfDeviceId(f.runnerId),
      },
      rule: "allow",
    });
    const hiddenServer = `app_${randomUUID()}`;
    const shownPlugin = shownServer;
    const grant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: "app_shown" }, access: "read" },
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: shownPlugin },
          access: "read",
        },
      ],
    };
    const agent = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant,
    });
    const authority = new PluginAuthority({
      store: storeFixture.store as OpensteerStore,
      settings: new PluginAgentStore(storeFixture.database),
      owner: async () => f.userId,
    });
    const caller = { ...selectedCaller(f.userId, agent.id, grant), key: `connection:${agent.id}` };
    const app = (slug: string) => ({
      id: AppId.make(`app_${slug}`),
      slug: AppSlug.make(slug),
      name: `${slug} plugin`,
      activeVersion: VersionId.make("dpl_fixture"),
    });
    const provider = (serverId: string, name: string) => ({
      id: `app_server_${serverId}`,
      name,
      slug: name.toLowerCase().replace(/\s/gu, "-"),
      version: "dpl_fixture",
      tools: [],
    });
    const listed = await authority.scoped(caller, async () => {
      const context = authority.admit(caller);
      const backend = compositeBackend(
        {
          engine: {
            apps: { list: () => Effect.succeed([app("shown"), app("hidden")]) },
          } as never as PluginEngine,
          accounts: {} as ReturnType<typeof engineAccounts>,
          owner: OwnerId.make(f.userId),
        },
        context,
        {
          authorize: (input) => Effect.promise(() => authority.authorize({ ...context, ...input })),
          providers: () =>
            Effect.succeed([
              provider(shownServer, "Shown server"),
              provider(hiddenServer, "Hidden server"),
            ]),
          call: () => Effect.die("Unexpected call"),
        },
      );
      return Effect.runPromise(backend.listApps());
    });
    expect(listed.map((entry) => entry.id)).toEqual(["app_shown", `app_server_${shownServer}`]);
    expect(listed.some((entry) => "blocked" in entry)).toBe(false);
    expect(names(listed, ["app_hidden", "hidden plugin", hiddenServer, "Hidden server"])).toEqual(
      [],
    );
  });

  it("what is taken out of a whole device reads everywhere as what does not exist", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("listing-excluded");
    const home = await storeFixture.store.requireSelfDeviceId(f.runnerId);
    const [mac, phone, unknown] = [0, 1, 2].map(() => DeviceIdSchema.parse(createId("device")));
    await seedDevice(database, { id: mac!, ownerUserId: f.userId, name: "Covered Mac" });
    await seedDevice(database, {
      id: phone!,
      ownerUserId: f.userId,
      name: "Covered iPhone",
      kind: "phone",
    });
    const notes = { displayName: "Notes", bundleId: "com.apple.Notes", teamId: null };
    const mail = { displayName: "Mail", bundleId: "com.apple.mail", teamId: null };
    for (const app of [notes, mail])
      await chooseAccess(database, f.userId, { kind: "app", deviceId: mac!, app, rule: "allow" });
    await chooseAccess(database, f.userId, { kind: "screen", deviceId: phone!, rule: "allow" });
    const [shownServer, hiddenServer] = [
      await seedServerPlugin(database, {
        ownerId: f.userId,
        runnerId: f.runnerId,
        name: "Shown server",
      }),
      await seedServerPlugin(database, {
        ownerId: f.userId,
        runnerId: f.runnerId,
        name: "Hidden server",
      }),
    ];
    for (const pluginId of [shownServer, hiddenServer])
      await chooseAccess(database, f.userId, {
        kind: "plugin",
        pluginId,
        source: { kind: "device", deviceId: home },
        rule: "allow",
      });
    const none = { access: "read" as const, tools: [] };
    const plugin = (pluginId: string, deviceId?: DeviceId) => ({
      kind: "plugin" as const,
      target: { kind: "installed" as const, pluginId, ...(deviceId ? { deviceId } : {}) },
    });
    const grant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        ...[home, mac!, phone!].map((deviceId) => ({ kind: "device" as const, deviceId })),
        { ...macAppTarget(mac!, mail.bundleId, mail.displayName), ...none },
        { ...screenTarget(phone!), ...none },
        { ...plugin(hiddenServer, home), ...none },
        { ...plugin("app_hidden"), ...none },
        { ...plugin("app_shown"), access: "read" as const },
      ],
    };
    const hidden = ["Mail", mail.bundleId, "Hidden server", hiddenServer, "app_hidden"];
    const url = await serveMcp(storeFixture, {
      computers: {
        machines: [{ deviceId: mac!, name: "Covered Mac" }],
        phones: [{ deviceId: phone!, name: "Covered iPhone", definitionId: "iphone-screen" }],
        installed: [notes, mail],
      },
    });
    const agent = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant,
    });

    // discover: the root, the Mac, and each hidden thing by its ID beside one that never was.
    const discover = async (args: Record<string, unknown>, id = "") =>
      JSON.stringify(await agent.client.callTool({ name: "discover", arguments: args }))
        .replaceAll(id.toLowerCase() || "\0", "X")
        .replaceAll(id || "\0", "X");
    const root = await discover({});
    expect(root).toContain("Notes");
    expect(root).not.toContain('"kind":"phone"');
    expect(names([root, await discover({ id: mac })], hidden)).toEqual([]);
    const byId = (id: string, name: string) => discover({ id }, name);
    const missing = "com.example.missing";
    expect(await byId(macAppThingId(mac!, mail.bundleId), mail.bundleId)).toBe(
      await byId(macAppThingId(mac!, missing), missing),
    );
    expect(await byId(phone!, phone!)).toBe(await byId(unknown!, unknown!));

    // The plugin engine's listings, each for a hidden plugin and for one that never was.
    const [held] = await connectionGrantsAsHeld(database, f.userId, [grant]);
    const caller = {
      ...selectedCaller(f.userId, agent.id, held!),
      key: `connection:${agent.id}`,
    };
    const authority = new PluginAuthority({
      store: storeFixture.store as OpensteerStore,
      settings: new PluginAgentStore(database),
      owner: async () => f.userId,
    });
    const app = (id: string) => ({
      id: AppId.make(id),
      slug: AppSlug.make(id.replace("app_", "")),
      name: `${id} plugin`,
      activeVersion: VersionId.make("dpl_fixture"),
    });
    await authority.scoped(caller, async () => {
      const context = authority.admit(caller);
      const backend = compositeBackend(
        {
          engine: {
            apps: { list: () => Effect.succeed([app("app_shown"), app("app_hidden")]) },
          } as never as PluginEngine,
          accounts: {} as ReturnType<typeof engineAccounts>,
          owner: OwnerId.make(f.userId),
        },
        context,
        {
          authorize: (input) => Effect.promise(() => authority.authorize({ ...context, ...input })),
          providers: () =>
            Effect.succeed(
              [shownServer, hiddenServer].map((id) => ({
                id: `app_server_${id}`,
                name: id === shownServer ? "Shown server" : "Hidden server",
                slug: `server-${id === shownServer ? "shown" : "hidden"}`,
                version: "dpl_fixture",
                tools: [],
              })),
            ),
          call: () => Effect.die("Unexpected call"),
        },
      );
      // What a search looks through is this list, so it finds nothing else either.
      const listed = await Effect.runPromise(backend.listApps());
      expect(listed.map(({ id }) => id)).toEqual(["app_shown", `app_server_${shownServer}`]);
      expect(names(listed, hidden)).toEqual([]);
      const answer = (work: Effect.Effect<unknown, unknown>, id: string) =>
        Effect.runPromise(work).then(
          (value) => ({ value }),
          (error: unknown) => ({ error: String(error).replaceAll(id, "X") }),
        );
      for (const [there, never] of [
        ["app_hidden", "app_missing"],
        [`app_server_${hiddenServer}`, `app_server_app_${randomUUID()}`],
      ] as const)
        for (const read of [
          (id: string) => answer(backend.listAccounts({ app: AppId.make(id) }), id),
          (id: string) => answer(backend.listTools({ app: AppId.make(id) }), id),
          (id: string) => answer(backend.searchableTools({ app: AppId.make(id) }), id),
        ]) {
          const refused = await read(there);
          expect(refused).toHaveProperty("error");
          expect(refused).toEqual(await read(never));
        }
    });

    // The rules it may read.
    const view = await accessView(database, f.userId, held!);
    expect(names(view, hidden)).toEqual([]);
    expect(names(view, ["Shown server", "Covered Mac", "Covered iPhone"])).toHaveLength(3);
    const iphone = view.devices.find(({ deviceId }) => deviceId === phone);
    expect(iphone?.features.map(({ kind }) => kind)).toEqual([
      "photos",
      "location",
      "calendar",
      "contacts",
      "reminders",
    ]);

    // A message that mentions them.
    const place = { type: "computer-app" as const, machineId: mac! };
    const part = await grantedContent(database, f.userId, held!, [
      { ...place, name: "Notes", app: notes },
      { ...place, name: "Mail", app: mail },
      { type: "phone", machineId: phone!, display: "Screen", name: "Covered iPhone" },
    ]);
    expect(part({ ...place, name: "Notes", app: notes })).toMatchObject({ name: "Notes" });
    const left = { type: "text", text: ungrantedPlaceText };
    expect(part({ ...place, name: "Mail", app: mail })).toEqual(left);
    expect(
      part({ type: "phone", machineId: phone!, display: "Screen", name: "Covered iPhone" }),
    ).toEqual(left);

    // Asking for one never reaches the person, and is answered as for a thing that never was.
    const access = new AccessAsk(database, () => {
      throw new Error("Nobody may be asked");
    });
    const asked = (target: Parameters<AccessAsk["ask"]>[1]) =>
      access.ask(caller, target, { callKey: randomUUID() }).then(
        (answer) => ({ answer }),
        (error: OpensteerError) => ({ code: error.code, message: error.message }),
      );
    const never = await asked({ kind: "screen", deviceId: unknown! });
    expect(never).toMatchObject({ code: "not_found" });
    for (const target of [
      { kind: "app", deviceId: mac!, app: mail },
      { kind: "screen", deviceId: phone! },
      { kind: "plugin", pluginId: hiddenServer, source: { kind: "device", deviceId: home } },
      { kind: "plugin", pluginId: hiddenServer, source: { kind: "plugin" } },
      { kind: "plugin", pluginId: `app_${randomUUID()}`, source: { kind: "plugin" } },
    ] as const)
      expect(await asked(target), JSON.stringify(target)).toEqual(never);
    // What the device does give is there to use.
    expect(await asked({ kind: "app", deviceId: mac!, app: notes })).toEqual({ answer: null });
  });

  it("asks whether the connection is live on every listing, as a prepared statement", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-liveness");
    const { list, asked } = await livenessFixture(storeFixture, f.userId);
    const sent = vi.spyOn(Client.prototype, "query");
    try {
      for (let ask = 0; ask < 3; ask++) expect(await list()).toMatchObject({ allowed: true });
      expect(sent.mock.calls.map(([query]) => asked(query)).filter(Boolean)).toEqual(
        Array.from({ length: 3 }, () =>
          expect.objectContaining({ name: expect.stringMatching(/^prepared_/) }),
        ),
      );
    } finally {
      sent.mockRestore();
    }
  });

  it("reads a revoked connection as not live through the plan its session already reuses", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-liveness-reused");
    const { agent, list, asked } = await livenessFixture(storeFixture, f.userId);
    const sent = vi.spyOn(Client.prototype, "query");
    const read = await list()
      .then(() => {
        const index = sent.mock.calls.findIndex(([query]) => asked(query));
        return {
          session: sent.mock.contexts[index] as unknown as Client,
          statement: { ...asked(sent.mock.calls[index]?.[0])! },
        };
      })
      .finally(() => sent.mockRestore());
    const live = async () => (await read.session.query(read.statement)).rows;
    const reused = async () =>
      Number(
        (
          await read.session.query<{ generic_plans: string }>(
            "select generic_plans from pg_prepared_statements where name = $1",
            [read.statement.name],
          )
        ).rows[0]?.generic_plans,
      );
    // PostgreSQL plans a statement for its values five times before it reuses one plan.
    for (let ask = 0; ask < 8; ask++) expect(await live()).toEqual([{ id: agent.id }]);
    const before = await reused();
    expect(before).toBeGreaterThan(0);
    await new AgentConnectionStore(storeFixture.database).revoke(f.userId, agent.id);
    expect(await live()).toEqual([]);
    expect(await reused()).toBe(before + 1);
  });

  it("refuses a listing whose connection is revoked between its admission and the liveness read", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-liveness-between");
    const { agent, list, asked } = await livenessFixture(storeFixture, f.userId);
    expect(await list()).toMatchObject({ allowed: true });
    const query = Client.prototype.query as (...args: unknown[]) => Promise<{ rows: unknown[] }>;
    const answers: unknown[][] = [];
    const reading = Promise.withResolvers<void>();
    const revoked = Promise.withResolvers<void>();
    const sent = vi.spyOn(Client.prototype, "query").mockImplementation(function (
      this: Client,
      ...args: unknown[]
    ) {
      if (!asked(args[0])) return query.apply(this, args);
      reading.resolve();
      return revoked.promise
        .then(() => query.apply(this, args))
        .then((result) => {
          answers.push(result.rows);
          return result;
        });
    } as never);
    try {
      const listed = list();
      // This read is asked only once the admission before it has found the connection live.
      await Promise.race([reading.promise, listed]);
      await new AgentConnectionStore(storeFixture.database).revoke(f.userId, agent.id);
      revoked.resolve();
      expect(await listed).toEqual({ allowed: false });
    } finally {
      revoked.resolve();
      sent.mockRestore();
    }
    expect(answers).toEqual([[]]);
  });
});

/** A connected agent that lists plugins, and the statement that asks whether it is still live. */
async function livenessFixture(storeFixture: Parameters<typeof serveMcp>[0], userId: UserId) {
  const grant: AgentGrant = {
    scope: "selected",
    tasks: false,
    resources: [
      { kind: "plugin", target: { kind: "installed", pluginId: "shown" }, access: "read" },
    ],
  };
  const agent = await connection(storeFixture.store, await serveMcp(storeFixture), {
    userId,
    accessMode: "full-access",
    grant,
  });
  const authority = new PluginAuthority({
    store: storeFixture.store as OpensteerStore,
    settings: new PluginAgentStore(storeFixture.database),
    owner: async () => userId,
  });
  const caller = selectedCaller(userId, agent.id, grant);
  return {
    agent,
    list: () =>
      authority.scoped(caller, () =>
        authority.authorize({ ...authority.admit(caller), operation: "listApps" }),
      ),
    asked: (query: unknown) => {
      const statement = (typeof query === "string" ? { text: query } : query) as {
        name?: string;
        text: string;
        values?: unknown[];
      };
      return statement.text.startsWith('select "id" from "agent_connections"')
        ? statement
        : undefined;
    },
  };
}
