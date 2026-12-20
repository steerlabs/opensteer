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
  type UserId,
} from "@opensteer/core";
import { AgentConnectionStore, PluginAgentStore, type OpensteerStore } from "@opensteer/database";
import { machineAccessPolicyDefault } from "@opensteer/protocol";
import { AgentWorkService } from "../agent-work/agent-work-service.js";
import { requireDeviceAccess } from "../administration/device-access.js";
import { BrowserScriptConfinement, BrowserToolHandlers } from "./handlers/browser.js";
import { TabToolHandlers } from "./handlers/tabs.js";
import { AgentPersonTools } from "./handlers/agent-person.js";
import type { TabServicePort } from "../tabs/ports.js";
import { authorizeTabTarget, tabReadAuthority } from "../tabs/tab-authority.js";
import { createIntegrationId } from "@opensteer/integration-core";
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
    const [notes, mail, safari, screen] = [0, 1, 2, 3].map(() => createIntegrationId("connection"));
    const machine = (deviceId: string, name: string, apps: readonly (readonly string[])[]) => ({
      deviceId,
      definitionId: "macos-app",
      name,
      state: "ready",
      appApproval: "ask",
      apps: apps.map(([connectionId, appName, bundleId]) => ({
        connectionId,
        name: appName,
        bundleId,
        teamId: null,
        access: "read-write",
      })),
    });
    const inventory = {
      machines: [
        machine(granted!, "Granted Mac", [
          [notes!, "Notes", "com.apple.Notes"],
          [mail!, "Mail", "com.apple.mail"],
        ]),
        machine(other!, "Hidden Mac", [[safari!, "Safari", "com.apple.Safari"]]),
      ],
      phones: [
        {
          deviceId: phone,
          definitionId: "iphone-screen",
          name: "Granted iPhone",
          state: "ready",
          connection: { connectionId: screen, access: "read-write" },
          blockedByOwner: false,
        },
        {
          deviceId: otherPhone,
          definitionId: "android-phone",
          name: "Hidden Pixel",
          state: "ready",
          connection: null,
          blockedByOwner: false,
        },
      ],
    };
    const installed = [
      { identity: { displayName: "Notes", bundleId: "com.apple.Notes" } },
      { identity: { displayName: "Calculator", bundleId: "com.apple.calculator" } },
      { identity: { displayName: "Mail", bundleId: "com.apple.mail" } },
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
    // The approvals the grant names, as the Home stores them: what the one rule lends.
    for (const [deviceId, name, kind] of [
      [granted!, "Granted Mac", "computer"],
      [phone!, "Granted iPhone", "phone"],
    ] as const)
      await seedDevice(storeFixture.database, { id: deviceId, ownerUserId: f.userId, name, kind });
    await seedDeviceApproval(storeFixture.database, {
      id: notes!,
      ownerUserId: f.userId,
      deviceId: granted!,
      name: "Notes",
      app: { bundleId: "com.apple.Notes", displayName: "Notes" },
    });
    await seedDeviceApproval(storeFixture.database, {
      id: screen!,
      ownerUserId: f.userId,
      deviceId: phone!,
      name: "Granted iPhone",
      definitionId: "iphone-screen",
    });
    const url = await serveMcp(storeFixture, {
      discoverSources: {
        tabs: { project: async () => ({ tabs: windows, layout: { revision: 0, items: [] } }) },
      },
      computerApps: {
        computerUseInventory: async () => inventory,
        installedComputerApps: (async (input: { offset: number; limit: number }) => ({
          apps: installed.slice(input.offset, input.offset + input.limit),
          total: installed.length,
        })) as never,
      },
    });
    const agent = await connection(storeFixture.store, url, {
      userId: f.userId,
      accessMode: "full-access",
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "computer-app",
            approvalId: notes!,
            deviceId: granted!,
            app: { kind: "mac-app", bundleId: "com.apple.Notes", teamId: null },
          },
          {
            kind: "computer-app",
            approvalId: screen!,
            deviceId: phone!,
            app: { kind: "phone-screen", definitionId: "iphone-screen" },
          },
        ],
      },
    });
    const hidden = [other!, "Hidden Mac", "Safari", "Mail", mail!, otherPhone!, "Hidden Pixel"];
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
    const [notes, mail, safari, screen] = [0, 1, 2, 3].map(() => createIntegrationId("connection"));
    for (const [deviceId, name, kind] of [
      [mac!, "Covered Mac", "computer"],
      [other!, "Hidden Mac", "computer"],
      [phone!, "Covered iPhone", "phone"],
    ] as const)
      await seedDevice(storeFixture.database, { id: deviceId, ownerUserId: f.userId, name, kind });
    for (const [id, deviceId, name, bundleId] of [
      [notes!, mac!, "Notes", "com.apple.Notes"],
      [mail!, mac!, "Mail", "com.apple.mail"],
      [safari!, other!, "Safari", "com.apple.Safari"],
    ] as const)
      await seedDeviceApproval(storeFixture.database, {
        id,
        ownerUserId: f.userId,
        deviceId,
        name,
        app: { bundleId, displayName: name },
      });
    await seedDeviceApproval(storeFixture.database, {
      id: screen!,
      ownerUserId: f.userId,
      deviceId: phone!,
      name: "Covered iPhone",
      definitionId: "iphone-screen",
    });
    const app = (connectionId: string, name: string, bundleId: string) => ({
      connectionId,
      name,
      bundleId,
      teamId: null,
      access: "read-write",
    });
    const machine = (deviceId: string, name: string, apps: readonly ReturnType<typeof app>[]) => ({
      deviceId,
      definitionId: "macos-app",
      name,
      state: "ready",
      appApproval: "automatic",
      apps,
    });
    const url = await serveMcp(storeFixture, {
      discoverSources: {
        tabs: { project: async () => ({ tabs: [], layout: { revision: 0, items: [] } }) },
      },
      computerApps: {
        computerUseInventory: async () => ({
          machines: [
            machine(mac!, "Covered Mac", [
              app(notes!, "Notes", "com.apple.Notes"),
              app(mail!, "Mail", "com.apple.mail"),
            ]),
            machine(other!, "Hidden Mac", [app(safari!, "Safari", "com.apple.Safari")]),
          ],
          phones: [
            {
              deviceId: phone,
              definitionId: "iphone-screen",
              name: "Covered iPhone",
              state: "ready",
              connection: { connectionId: screen, access: "read-write" },
              blockedByOwner: false,
            },
          ],
        }),
        installedComputerApps: (async () => ({ apps: [], total: 0 })) as never,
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
    // The public catalog supplies IDs for install requests. The whole phone also covers its
    // device plugin sources, even while paused.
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
      ].sort(),
    );
    const overview = await agent.client.callTool({ name: "discover", arguments: {} });
    expect(overview.isError, JSON.stringify(overview.content)).not.toBe(true);
    // Every app approved on the covered Mac (Mail was never named), and the covered phone.
    expect(overview.structuredContent).toMatchObject({
      items: [
        { kind: "app", name: "Notes", use: { computerId: mac } },
        { kind: "app", name: "Mail", use: { computerId: mac } },
        { kind: "phone", id: phone },
      ],
    });
    expect(names(overview, [other!, "Hidden Mac", "Safari", safari!])).toEqual([]);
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
    // An app approved on that Mac, and one never approved there.
    await seedDeviceApproval(database, {
      id: createIntegrationId("connection"),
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

  it("discover: an approval blocked, or made again as a new row, reads exactly as one never made", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("listing-blocked-approvals");
    const mac = DeviceIdSchema.parse(createId("device"));
    const [held, blocked, stale, renewed] = [0, 1, 2, 3].map(() =>
      createIntegrationId("connection"),
    );
    await seedDevice(storeFixture.database, { id: mac, ownerUserId: f.userId, name: "Studio Mac" });
    const approve = (
      id: string,
      name: string,
      bundleId: string,
      more: { status?: "revoked"; blockedAt?: Date } = {},
    ) =>
      seedDeviceApproval(storeFixture.database, {
        id,
        ownerUserId: f.userId,
        deviceId: mac,
        name,
        app: { bundleId, displayName: name },
        ...more,
      });
    await approve(held!, "Notes", "com.apple.Notes");
    // The person blocked Mail; Safari's approval was removed and made again, a new row.
    await approve(blocked!, "Mail", "com.apple.mail", { blockedAt: new Date() });
    await approve(stale!, "Safari", "com.apple.Safari", { status: "revoked" });
    await approve(renewed!, "Safari", "com.apple.Safari");
    const app = (connectionId: string, name: string, bundleId: string) => ({
      connectionId,
      name,
      bundleId,
      teamId: null,
      access: "read-write",
    });
    // The person's whole inventory, as the Home lists it to them: Mail blocked, Safari's new row.
    const url = await serveMcp(storeFixture, {
      computerApps: {
        computerUseInventory: async () => ({
          machines: [
            {
              deviceId: mac,
              definitionId: "macos-app",
              name: "Studio Mac",
              state: "ready",
              appApproval: "ask",
              apps: [
                app(held!, "Notes", "com.apple.Notes"),
                app(blocked!, "Mail", "com.apple.mail"),
                app(renewed!, "Safari", "com.apple.Safari"),
              ],
            },
          ],
          phones: [],
        }),
        installedComputerApps: (async () => ({ apps: [], total: 0 })) as never,
      },
    });
    const named = (approvalId: string, bundleId: string) => ({
      kind: "computer-app" as const,
      approvalId,
      deviceId: mac,
      app: { kind: "mac-app" as const, bundleId, teamId: null },
    });
    const agent = (resources: AgentGrant extends infer G ? G : never) =>
      connection(storeFixture.store, url, {
        userId: f.userId,
        accessMode: "full-access",
        grant: resources,
      });
    const [inventedMail, inventedSafari] = [0, 1].map(() => createIntegrationId("connection"));
    const selected = (mail: string, safari: string): AgentGrant => ({
      scope: "selected",
      tasks: false,
      resources: [
        named(held!, "com.apple.Notes"),
        named(mail, "com.apple.mail"),
        named(safari, "com.apple.Safari"),
      ],
    });
    /** Discover's root, by device and by app, with the two named ids written as X and Y. */
    const read = async (grant: AgentGrant, mail: string, safari: string) => {
      const { client } = await agent(grant);
      const discover = (args: Record<string, unknown>) =>
        client.callTool({ name: "discover", arguments: args });
      const seen = [
        await discover({}),
        await discover({ id: mac }),
        await discover({ id: mail }),
        await discover({ id: safari }),
      ];
      return JSON.stringify(seen).replaceAll(mail, "X").replaceAll(safari, "Y");
    };
    const shown = await read(selected(blocked!, stale!), blocked!, stale!);
    expect(shown).toBe(
      await read(selected(inventedMail!, inventedSafari!), inventedMail!, inventedSafari!),
    );
    expect(shown).toContain("Notes");
    expect(shown).not.toMatch(/Mail|Safari/u);
    // Everything: the blocked approval is not there at all; what the rule lends is.
    const everything = await read({ scope: "everything" }, blocked!, renewed!);
    expect(everything).not.toContain("Mail");
    expect(everything).toContain("Notes");
    expect(everything).toContain("Safari");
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
    const [profile, hiddenProfile] = [createId("browserProfile"), createId("browserProfile")];
    const phoneId = createId("device");
    const screenApproval = createIntegrationId("connection");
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
    await seedDeviceApproval(storeFixture.database, {
      id: screenApproval,
      ownerUserId: f.userId,
      deviceId: phoneId,
      name: "Shared iPhone",
      definitionId: "iphone-screen",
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
    const [approval, staleApproval] = [
      createIntegrationId("connection"),
      createIntegrationId("connection"),
    ];
    // As the Home stores them: Notes approved on the granted Mac, and the hidden Mac's approval
    // since revoked. What the one rule lends decides what the grant is shown.
    await seedDeviceApproval(storeFixture.database, {
      id: approval,
      ownerUserId: f.userId,
      deviceId: await storeFixture.store.requireSelfDeviceId(granted),
      name: "Notes",
      app: { bundleId: "com.apple.Notes", displayName: "Notes" },
    });
    await seedDeviceApproval(storeFixture.database, {
      id: staleApproval,
      ownerUserId: f.userId,
      deviceId: await storeFixture.store.requireSelfDeviceId(hidden),
      name: "Notes",
      app: { bundleId: "com.apple.Notes", displayName: "Notes" },
      status: "revoked",
    });
    const grant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        // A stored grant names an app by its bundle id in lower case.
        {
          kind: "computer-app",
          approvalId: approval,
          deviceId: DeviceIdSchema.parse(granted),
          app: { kind: "mac-app", bundleId: "com.apple.notes", teamId: null },
        },
        // Granted once, but the person has since revoked the app's approval on that Mac.
        {
          kind: "computer-app",
          approvalId: staleApproval,
          deviceId: DeviceIdSchema.parse(hidden),
          app: { kind: "mac-app", bundleId: "com.apple.notes", teamId: null },
        },
        { kind: "browser-profile", profileId: profile },
      ],
    };
    const approvals = [
      { id: approval, status: "active", computer: { deviceId: granted, blockedAt: null } },
      { id: staleApproval, status: "revoked", computer: { deviceId: hidden, blockedAt: null } },
      {
        id: screenApproval,
        status: "active",
        definitionId: "iphone-screen",
        computer: { deviceId: phoneId, blockedAt: null, access: "read-write" },
      },
    ];
    // A shell on every computer: none of them is the selected agent's to see.
    const store = new Proxy(storeFixture.store, {
      get(target, property) {
        if (property === "listActiveShellSessions")
          return async () => [{ sessionId: "shell-session-secret", cwd: "/Users/secret" }];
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
          computerApps: { status: () => [], attached: () => false, deviceStatus: () => null },
          integrations: { devices: { deviceConnections: async () => approvals } },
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
    expect(profiles.profiles[0]?.home).toEqual({ reachable: true });
    expect(
      names(profiles, [hidden, "Hidden Mac", hiddenProfile, "Hidden profile", "bank.example"]),
    ).toEqual([]);

    const phoneGrant: AgentGrant = {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "browser-profile", profileId: profile },
        {
          kind: "computer-app",
          approvalId: screenApproval,
          deviceId: phoneId,
          app: { kind: "phone-screen", definitionId: "iphone-screen" },
        },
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
        origin: new URL("https://personal.mcp.test"),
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
      computerApps: {
        computerUseInventory: async () => ({
          machines: [],
          phones: [
            {
              deviceId: phoneId,
              connectionId: screenApproval,
              name: "Shared iPhone",
              definitionId: "iphone-screen",
              state: "unavailable",
              availability: { state: "unavailable", reason: { kind: "driver-stopped" } },
              setup: {
                location: "driver-mac",
                driverRunnerName: "Hidden Mac",
                driverRunnerId: hidden,
              },
            },
          ],
        }),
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
        computerId: f.runnerId,
        state: "running",
        multiple: true,
        installations: [
          {
            deviceId: DeviceIdSchema.parse(createId("device")),
            installationId: row.id,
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
