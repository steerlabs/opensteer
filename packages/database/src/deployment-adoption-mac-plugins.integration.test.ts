import { rebindPersonalAgentHome } from "./personal-settings-store.js";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  allTools,
  createId,
  readOnlyTools,
  type EnvironmentId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { createIntegrationId, type LocalMcpTool } from "@opensteer/integration-core";
import { sql } from "kysely";
import { expect } from "vitest";
import { setAccessRule } from "./access-rule-store.js";
import { accessSubject, reachesAccessTarget } from "./access-target.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createDatabase } from "./connection.js";
import { completeDeploymentAdoption } from "./deployment-adoption.js";
import { grantedThing } from "./device-things.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  decideInstallation,
  defaultPluginRules,
  effectivePluginRule,
  installationOnDevice,
} from "./plugin-rule-store.js";
import { PluginServerStore } from "./plugin-server-store.js";
import { PluginStore } from "./plugin-store.js";
import {
  connectionGrantsAsHeld,
  coveredPluginServers,
  grantedInstallation,
} from "./resource-access.js";
import { personalComputerGrant } from "./runner-store.js";
import { testRunnerDescriptor } from "./runner-fixture.test-support.js";
import { jsonValue, threadPathLinks } from "./store-primitives.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";

const calendarTools: readonly LocalMcpTool[] = [
  {
    name: "list_events",
    title: "List events",
    description: "Lists calendar events.",
    inputSchema: { type: "object", properties: { from: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_event",
    title: "Create event",
    description: "Creates a calendar event.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
    annotations: { readOnlyHint: false },
  },
];

const listEventsTool = { name: "list_events", readOnly: true } as const;
const createEventTool = { name: "create_event", readOnly: false } as const;

async function adopt(
  f: StoreFixture,
  options: {
    readonly promote?: { readonly runnerId: RunnerId; readonly environmentId: EnvironmentId };
  } = {},
) {
  await sql`create table deployment_adoption_in_progress (archive_id text not null, started_at timestamptz not null default now())`.execute(
    f.database,
  );
  await sql`insert into deployment_adoption_in_progress (archive_id) values (${`arc_${randomUUID()}`})`.execute(
    f.database,
  );
  const deployment = await f.database
    .selectFrom("deployments")
    .selectAll()
    .executeTakeFirstOrThrow();
  const database = createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 });
  try {
    return await completeDeploymentAdoption(
      database,
      {
        deploymentId: deployment.id,
        archiveCreatedAt: new Date(),
        source: {
          hostInstanceId: deployment.activeHostInstanceId,
          epoch: deployment.epoch,
          verificationKeys: [{ algorithm: "Ed25519", spki: "AAAA" }],
        },
        target: {
          hostInstanceId: createId("hostInstance"),
          canonicalOrigin: "http://target.example.invalid:4310",
          deploymentShape: { kind: "personal" },
          environmentId: options.promote?.environmentId ?? createId("environment"),
        },
        ...(options.promote ? { promoteRunnerId: options.promote.runnerId } : {}),
        links: threadPathLinks,
      },
      new Date(),
    );
  } finally {
    await database.destroy();
  }
}

async function enrollRunner(
  f: StoreFixture,
  input: {
    readonly createdBy: UserId | null;
    readonly name: string;
    readonly runnerKind: "main" | "local";
    readonly platform: "macos" | "linux";
  },
) {
  const keys = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const id = `ren_${randomUUID()}`;
  await f.store.createRunnerEnrollment({
    allowedModules: personalComputerGrant,
    createdBy: input.createdBy,
    expiresAt: new Date(Date.now() + 600_000),
    id,
    idempotencyKey: id,
    name: input.name,
    requestFingerprint: id,
    runnerKind: input.runnerKind,
    ...(input.runnerKind === "main" ? { mainEnrollmentPurpose: "initial" as const } : {}),
    tokenHash: `sha256:${id}`,
    preparedIdentity: { runnerId, publicKeyPem },
  });
  const descriptor = testRunnerDescriptor({
    environmentId,
    name: input.name,
    runnerId,
    runnerKind: input.runnerKind,
  });
  await f.store.enrollRunnerConnection({
    descriptor,
    enrollmentTokenHash: `sha256:${id}`,
    publicKeyPem,
    publicKeyFingerprint: `sha256:${createHash("sha256").update(publicKeyPem).digest("base64url")}`,
  });
  const { deviceId } = await f.database
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("runnerId", "=", runnerId)
    .where("role", "=", "self")
    .executeTakeFirstOrThrow();
  await f.database
    .updateTable("devices")
    .set({ platform: input.platform })
    .where("id", "=", deviceId)
    .execute();
  return { runnerId, environmentId, deviceId };
}

async function seedMacMain(f: StoreFixture) {
  const task = await f.createRunFixture("mac-plugin-roundtrip");
  const runner = await f.database
    .selectFrom("runners")
    .select("id")
    .where("kind", "=", "main")
    .where("ownerKind", "=", "deployment")
    .executeTakeFirstOrThrow();
  const publicKeyPem = generateKeyPairSync("ed25519")
    .publicKey.export({ format: "pem", type: "spki" })
    .toString();
  await f.database
    .updateTable("runners")
    .set({
      allowedModules: jsonValue(personalComputerGrant),
      device: jsonValue({ app: "opensteer", platform: "macos", form: "desktop" }),
      publicKeyPem,
    })
    .where("id", "=", runner.id)
    .execute();
  const environment = await f.database
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", runner.id)
    .executeTakeFirstOrThrow();
  const { deviceId } = await f.database
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("runnerId", "=", runner.id)
    .where("role", "=", "self")
    .executeTakeFirstOrThrow();
  await f.database
    .updateTable("devices")
    .set({
      platform: "macos",
      facts: sql`${JSON.stringify({
        plugins: { "com.opensteer.plugin.apple-calendar": { calendars: "granted" } },
      })}::jsonb`,
    })
    .where("id", "=", deviceId)
    .execute();
  return {
    userId: task.userId,
    runnerId: runner.id,
    environmentId: environment.id,
    deviceId,
  };
}

async function seedMacCalendarPlugin(
  f: StoreFixture,
  input: { readonly owner: UserId; readonly runnerId: RunnerId; readonly catalogId?: string },
) {
  const plugins = new PluginStore(f.database);
  const serverStore = new PluginServerStore(f.database);
  const publishKey = `cal-${randomUUID()}`;
  const reserved = await plugins.reserve({
    ownerId: input.owner,
    callerKey: "catalog",
    publishKey,
    name: "Calendar",
    source: {
      origin: "catalog",
      id: input.catalogId ?? "apple-calendar",
      installed: { version: 1, digest: "a".repeat(64) },
    },
  });
  if (reserved.kind !== "reserved") throw new Error("Expected reserved Mac plugin version");
  const descriptor = {
    kind: "app" as const,
    platforms: ["macos"] as const,
    launch: {
      type: "mac-app" as const,
      bundleId: "com.opensteer.plugin.apple-calendar",
      name: "Opensteer Calendar",
      url: `https://catalog.opensteer.com/blobs/${"1".repeat(64)}.zip`,
      sha256: "1".repeat(64),
      size: 1_000,
      build: 1,
    },
    tools: calendarTools,
    permissions: ["calendars"],
  };
  const staged = await serverStore.stage({
    ownerId: input.owner,
    pluginId: reserved.pluginId,
    computerId: input.runnerId,
    descriptor,
    version: reserved.nextVersion,
  });
  const connectionId = createIntegrationId("connection");
  const toolMaterials = calendarTools.map((tool) => ({
    id: createIntegrationId("tool"),
    connectionId,
    name: tool.name,
    title: tool.title ?? tool.name,
    description: tool.description ?? "",
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations ?? {},
    status: "active" as const,
  }));
  await commitPersonalMutation(f.database, (tx) =>
    plugins.commitVersion(tx, {
      ownerId: input.owner,
      pluginId: reserved.pluginId,
      nextVersion: reserved.nextVersion,
      callerKey: "catalog",
      publishKey,
      name: "Calendar",
      pageSource: null,
      server: descriptor,
      stagedServer: {
        installationId: staged.installationId,
        computerId: input.runnerId,
        generation: Number(staged.generation),
        tools: toolMaterials,
      },
    }),
  );
  const placement = await serverStore.forComputer(input.owner, reserved.pluginId, input.runnerId);
  if (!placement) throw new Error("Expected Calendar placement on Mac");
  return { pluginId: reserved.pluginId, installationId: placement.installationId };
}

async function seedOrdinaryPlugin(f: StoreFixture, owner: UserId) {
  const plugins = new PluginStore(f.database);
  const publishKey = `notes-${randomUUID()}`;
  const reserved = await plugins.reserve({
    ownerId: owner,
    callerKey: "catalog",
    publishKey,
    name: "Notes",
    source: {
      origin: "catalog",
      id: "notes",
      installed: { version: 1, digest: "b".repeat(64) },
    },
  });
  if (reserved.kind !== "reserved") throw new Error("Expected reserved ordinary plugin version");
  await commitPersonalMutation(f.database, (tx) =>
    plugins.commitVersion(tx, {
      ownerId: owner,
      pluginId: reserved.pluginId,
      nextVersion: reserved.nextVersion,
      callerKey: "catalog",
      publishKey,
      name: "Notes",
      pageSource: null,
      sandbox: {
        deploymentId: `dep_${randomUUID()}`,
        buildId: "build_notes",
        sourceRef: "refs/heads/main",
        sourceCommit: null,
        hasPage: false,
      },
    }),
  );
  return reserved.pluginId;
}

async function seedIphone(f: StoreFixture, owner: UserId) {
  const { id: deploymentId } = await f.database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();
  const deviceId = createId("device");
  const now = new Date();
  await f.database
    .insertInto("devices")
    .values({
      id: deviceId,
      deploymentId,
      ownerKind: "user",
      ownerUserId: owner,
      kind: "phone",
      platform: "ios",
      name: "Tim's iPhone",
      accessPolicy: sql`${JSON.stringify({
        use: true,
        agents: false,
        commands: false,
        forwarding: false,
        browser: false,
        files: "refuse",
        shares: [],
        apps: [],
        rules: { preset: "ask", kept: { browser: false, runTasks: false, forwarding: false } },
      })}::jsonb`,
      facts: sql`'{}'::jsonb`,
      createdAt: now,
      updatedAt: now,
    })
    .execute();
  return deviceId;
}

async function saveAccess(
  f: StoreFixture,
  owner: UserId,
  change: Parameters<typeof setAccessRule>[1]["change"],
) {
  const command = {
    type: "access.set" as const,
    change,
    idempotencyKey: `access-${randomUUID()}`,
  };
  await setAccessRule(f.database, command, {
    ownerUserId: owner,
    identity: {
      type: command.type,
      idempotencyKey: command.idempotencyKey,
      requestedBy: owner,
      authoritySource: { kind: "person" },
      request: command,
    },
  });
}

describeStore("Mac plugins across main computer adoption", (test) => {
  test("preserves Mac plugin placement, refused account, ask-first tool, narrowed agent grant, ordinary plugin rules, and iPhone settings across Mac -> Cloud -> Mac without duplicates", async ({
    storeFixture: f,
  }) => {
    const mac = await seedMacMain(f);
    const calendar = await seedMacCalendarPlugin(f, { owner: mac.userId, runnerId: mac.runnerId });
    const notesPluginId = await seedOrdinaryPlugin(f, mac.userId);
    const iphoneDeviceId = await seedIphone(f, mac.userId);

    // Mac plugin rules: Ask first on the Mac copy, refused account, allowed read-only account.
    await saveAccess(f, mac.userId, {
      kind: "plugin",
      pluginId: calendar.pluginId,
      source: { kind: "device", deviceId: mac.deviceId },
      rule: "ask",
      tools: { kind: "selected", names: ["list_events", "create_event"] },
    });
    await saveAccess(f, mac.userId, {
      kind: "plugin",
      pluginId: calendar.pluginId,
      source: { kind: "account", accountId: "acc_refused" },
      rule: "refuse",
    });
    await saveAccess(f, mac.userId, {
      kind: "plugin",
      pluginId: calendar.pluginId,
      source: { kind: "account", accountId: "acc_work" },
      rule: "allow",
      tools: readOnlyTools,
    });

    // Ordinary (non-Mac) plugin rules: refused account + allowed read-only account.
    await saveAccess(f, mac.userId, {
      kind: "plugin",
      pluginId: notesPluginId,
      source: { kind: "account", accountId: "acc_notes_refused" },
      rule: "refuse",
    });
    await saveAccess(f, mac.userId, {
      kind: "plugin",
      pluginId: notesPluginId,
      source: { kind: "account", accountId: "acc_notes_work" },
      rule: "allow",
      tools: readOnlyTools,
    });

    // iPhone device rules: distinct settings that must stay with the phone.
    await saveAccess(f, mac.userId, {
      kind: "calendar",
      deviceId: iphoneDeviceId,
      rule: "allow",
      tools: { kind: "selected", names: ["list_events"] },
    });
    await saveAccess(f, mac.userId, {
      kind: "photos",
      deviceId: iphoneDeviceId,
      rule: "refuse",
    });
    await saveAccess(f, mac.userId, {
      kind: "screen",
      deviceId: iphoneDeviceId,
      rule: "ask",
    });

    // Narrowed connected agent: read-only list_events on Mac Calendar, notes_work read-only, iPhone calendar read-only.
    const connections = new AgentConnectionStore(f.database);
    const connection = await connections.create({
      userId: mac.userId,
      label: "Narrowed Assistant",
      clientName: "Narrowed Assistant",
      accessMode: "approval-required",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 600_000),
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: calendar.pluginId, deviceId: mac.deviceId },
            access: "read",
            tools: ["list_events"],
          },
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: notesPluginId },
            access: "read-write",
            accounts: [{ accountId: "acc_notes_work", access: "read" }],
          },
          {
            kind: "device-thing",
            deviceId: iphoneDeviceId,
            thing: "calendar",
            access: "read",
          },
        ],
      },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });

    const snapshot = async () => {
      const serverRow = await f.database
        .selectFrom("pluginServers")
        .select([
          "installationId",
          "pluginId",
          "computerId",
          "version",
          "retired",
          "accessRule",
          "accessLevel",
          "accessTools",
        ])
        .where("pluginId", "=", calendar.pluginId)
        .execute();
      const tools = await f.database
        .selectFrom("pluginServerTools")
        .select(["installationId", "name", "version"])
        .where("installationId", "=", calendar.installationId)
        .orderBy("name")
        .execute();
      const calSettings = await f.database
        .selectFrom("pluginAgentSettings")
        .select(["decision", "tools", "accountRules", "askUnlisted"])
        .where("ownerUserId", "=", mac.userId)
        .where("pluginId", "=", calendar.pluginId)
        .executeTakeFirstOrThrow();
      const notesSettings = await f.database
        .selectFrom("pluginAgentSettings")
        .select(["decision", "tools", "accountRules", "askUnlisted"])
        .where("ownerUserId", "=", mac.userId)
        .where("pluginId", "=", notesPluginId)
        .executeTakeFirstOrThrow();
      const copy = await installationOnDevice(
        f.database,
        calendar.pluginId,
        mac.deviceId,
      ).executeTakeFirstOrThrow();
      const { grant } = await f.database
        .selectFrom("agentConnections")
        .select("grant")
        .where("id", "=", connection.id)
        .executeTakeFirstOrThrow();
      const [held] = await connectionGrantsAsHeld(f.database, mac.userId, [grant]);
      const macDevice = await f.database
        .selectFrom("devices")
        .select(["id", "kind", "ownerKind", "platform", "facts"])
        .where("id", "=", mac.deviceId)
        .executeTakeFirstOrThrow();
      const iphoneRules = await f.database
        .selectFrom("deviceRules")
        .select(["thing", "rule", "access", "tools"])
        .where("deviceId", "=", iphoneDeviceId)
        .orderBy("thing")
        .execute();
      const iphoneCalendarSubject = await accessSubject(f.database, mac.userId, {
        kind: "calendar",
        deviceId: iphoneDeviceId,
      });
      return {
        serverRow,
        tools,
        calSettings,
        notesSettings,
        listDecision: decideInstallation(calSettings, copy, {
          given: allTools,
          tool: listEventsTool,
        }),
        createDecision: decideInstallation(calSettings, copy, {
          given: allTools,
          tool: createEventTool,
        }),
        refusedAccount: effectivePluginRule(calSettings, "acc_refused"),
        workAccount: effectivePluginRule(calSettings, "acc_work"),
        notesRefusedAccount: effectivePluginRule(notesSettings, "acc_notes_refused"),
        notesWorkAccount: effectivePluginRule(notesSettings, "acc_notes_work"),
        coveredServers: coveredPluginServers(held!).map(
          (part) => part.installationId ?? part.pluginId,
        ),
        agentListScope: grantedInstallation(held!, calendar.installationId, listEventsTool),
        agentCreateScope: grantedInstallation(held!, calendar.installationId, createEventTool),
        agentReachesIphoneCalendar: reachesAccessTarget(
          held!,
          { kind: "calendar", deviceId: iphoneDeviceId },
          [],
        ),
        agentIphoneCalendarReadScope: grantedThing(
          held!,
          { deviceId: iphoneDeviceId, thing: "calendar", app: null },
          listEventsTool,
        ),
        agentIphoneCalendarWriteScope: grantedThing(
          held!,
          { deviceId: iphoneDeviceId, thing: "calendar", app: null },
          createEventTool,
        ),
        macFacts: macDevice.facts,
        iphoneRules,
        iphoneCalendarSubjectRule: iphoneCalendarSubject?.rule,
      };
    };

    const before = await snapshot();
    expect(before.serverRow).toEqual([
      {
        installationId: calendar.installationId,
        pluginId: calendar.pluginId,
        computerId: mac.runnerId,
        version: 1,
        retired: false,
        accessRule: "ask",
        accessLevel: "read-write",
        accessTools: ["list_events", "create_event"],
      },
    ]);
    expect(before.listDecision).toMatchObject({ answer: "ask" });
    expect(before.createDecision).toMatchObject({ answer: "ask" });
    expect(before.refusedAccount.decision).toBe("refuse");
    expect(before.workAccount).toEqual({ decision: "allow", tools: readOnlyTools });
    expect(before.notesRefusedAccount.decision).toBe("refuse");
    expect(before.notesWorkAccount).toEqual({ decision: "allow", tools: readOnlyTools });
    expect(before.coveredServers).toEqual([calendar.installationId]);
    expect(before.agentListScope).toEqual(readOnlyTools);
    expect(before.agentCreateScope).toBeNull();
    expect(before.agentReachesIphoneCalendar).toBe(true);
    expect(before.agentIphoneCalendarReadScope).toEqual(allTools);
    expect(before.agentIphoneCalendarWriteScope).toEqual({ kind: "selected", names: [] });
    expect(before.iphoneRules).toEqual([
      { thing: "calendar", rule: "allow", access: "read-write", tools: ["list_events"] },
      { thing: "photos", rule: "refuse", access: "read-write", tools: null },
      { thing: "screen", rule: "ask", access: "read-write", tools: null },
    ]);

    // --- Direction 1: Move Main from Mac -> Cloud Computer (Linux) ---
    const movedToCloud = await adopt(f);
    expect(movedToCloud.formerMainRunnerIds).toEqual([mac.runnerId]);
    expect(movedToCloud.promotedRunnerId).toBeNull();
    const cloud = await enrollRunner(f, {
      createdBy: null,
      name: "Cloud Computer",
      runnerKind: "main",
      platform: "linux",
    });

    const macOnCloud = await f.database
      .selectFrom("devices")
      .select(["id", "kind", "ownerKind", "platform", "accessPolicy"])
      .where("id", "=", mac.deviceId)
      .executeTakeFirstOrThrow();
    expect(macOnCloud).toMatchObject({
      id: mac.deviceId,
      kind: "computer",
      ownerKind: "user",
      platform: "macos",
    });
    expect(macOnCloud.accessPolicy.use).toBe(true);

    // Nothing installed on the Cloud Computer.
    expect(
      await f.database
        .selectFrom("pluginServers")
        .selectAll()
        .where("computerId", "=", cloud.runnerId)
        .execute(),
    ).toEqual([]);

    const onCloud = await snapshot();
    expect(onCloud).toEqual(before);

    // --- Direction 2: Move Main back from Cloud Computer -> the same Mac ---
    const movedBack = await adopt(f, {
      promote: { runnerId: mac.runnerId, environmentId: mac.environmentId },
    });
    expect(movedBack.promotedRunnerId).toBe(mac.runnerId);
    expect(movedBack.formerMainRunnerIds).toEqual([cloud.runnerId]);

    const macRestored = await f.database
      .selectFrom("devices")
      .select(["id", "kind", "ownerKind", "platform"])
      .where("id", "=", mac.deviceId)
      .executeTakeFirstOrThrow();
    expect(macRestored).toEqual({
      id: mac.deviceId,
      kind: "home",
      ownerKind: "deployment",
      platform: "macos",
    });

    // No duplicate plugins, installations, tools, Mac devices, or phones.
    expect(await f.database.selectFrom("plugins").select("id").execute()).toHaveLength(2);
    expect(
      await f.database.selectFrom("pluginServers").select("installationId").execute(),
    ).toHaveLength(1);
    expect(
      await f.database
        .selectFrom("devices")
        .select("id")
        .where("platform", "=", "macos")
        .where("removedAt", "is", null)
        .execute(),
    ).toEqual([{ id: mac.deviceId }]);
    expect(
      await f.database
        .selectFrom("devices")
        .select("id")
        .where("kind", "=", "phone")
        .where("removedAt", "is", null)
        .execute(),
    ).toEqual([{ id: iphoneDeviceId }]);

    const backOnMac = await snapshot();
    expect(backOnMac).toEqual(before);
  });

  test("opens no files on a Mac the owner had left at Ask first when Opensteer moves to it", async ({
    storeFixture: f,
  }) => {
    const { userId: owner } = await seedMacMain(f);
    await f.enablePersonalRemoteAccess();
    const { deviceId, runnerId, environmentId } = await enrollRunner(f, {
      createdBy: owner,
      name: "Secondary Mac",
      runnerKind: "local",
      platform: "macos",
    });
    await saveAccess(f, owner, { kind: "device", deviceId, access: "ask" });
    const policy = async () =>
      (
        await f.database
          .selectFrom("devices")
          .select("accessPolicy")
          .where("id", "=", deviceId)
          .executeTakeFirstOrThrow()
      ).accessPolicy;
    expect(await policy()).toMatchObject({ use: true, reach: "nobody" });

    await adopt(f, { promote: { runnerId, environmentId } });
    expect(
      await f.database
        .transaction()
        .execute((tx) =>
          rebindPersonalAgentHome(tx, { computerId: runnerId, path: "/Users/me/Opensteer" }),
        ),
    ).toBe(true);
    expect(await policy()).toMatchObject({ reach: "nobody", rules: { files: "ask" } });
  });

  test("asks first for what was on a 'No access' Mac once it is the main computer", async ({
    storeFixture: f,
  }) => {
    const firstMain = await seedMacMain(f);
    await f.enablePersonalRemoteAccess();
    const { deviceId, runnerId, environmentId } = await enrollRunner(f, {
      createdBy: firstMain.userId,
      name: "Secondary Mac",
      runnerKind: "local",
      platform: "macos",
    });
    const owner = firstMain.userId;
    const appOf = (bundleId: string) => ({
      platform: "macos" as const,
      bundleId,
      displayName: bundleId,
      teamId: "TEAM123456",
    });
    const [notes, bank] = [appOf("com.example.notes"), appOf("com.example.bank")];

    // Full access, one plugin and one app allowed by themselves, one of each refused, then off.
    await saveAccess(f, owner, { kind: "device", deviceId, access: "allow" });
    const follows = await seedMacCalendarPlugin(f, { owner, runnerId });
    const allowed = await seedMacCalendarPlugin(f, { owner, runnerId, catalogId: "allowed" });
    const refused = await seedMacCalendarPlugin(f, { owner, runnerId, catalogId: "refused" });
    const here = { kind: "device" as const, deviceId };
    await saveAccess(f, owner, {
      kind: "plugin",
      pluginId: allowed.pluginId,
      source: here,
      rule: "allow",
      tools: readOnlyTools,
    });
    await saveAccess(f, owner, {
      kind: "plugin",
      pluginId: refused.pluginId,
      source: here,
      rule: "refuse",
    });
    await saveAccess(f, owner, { kind: "app", deviceId, app: notes, rule: "allow" });
    await saveAccess(f, owner, { kind: "app", deviceId, app: bank, rule: "refuse" });
    await saveAccess(f, owner, { kind: "device", deviceId, access: "none" });

    const answers = async () => {
      const plugin = async (
        pluginId: string,
        tool: typeof listEventsTool | typeof createEventTool,
      ) =>
        decideInstallation(
          defaultPluginRules,
          await installationOnDevice(f.database, pluginId, deviceId).executeTakeFirstOrThrow(),
          { given: allTools, tool },
        ).answer;
      const thing = async (target: Parameters<typeof accessSubject>[2]) =>
        (await accessSubject(f.database, owner, target))?.rule.decision;
      return {
        follows: await plugin(follows.pluginId, createEventTool),
        allowed: await plugin(allowed.pluginId, listEventsTool),
        beyondItsTools: await plugin(allowed.pluginId, createEventTool),
        refused: await plugin(refused.pluginId, listEventsTool),
        apps: await thing({ kind: "apps", deviceId }),
        notes: await thing({ kind: "app", deviceId, app: notes }),
        bank: await thing({ kind: "app", deviceId, app: bank }),
      };
    };
    expect(new Set(Object.values(await answers()))).toEqual(new Set(["refuse"]));

    await adopt(f, { promote: { runnerId, environmentId } });

    expect(await answers()).toEqual({
      follows: "ask",
      allowed: "ask",
      beyondItsTools: "refuse",
      refused: "refuse",
      apps: "ask",
      notes: "ask",
      bank: "refuse",
    });
    // Files and commands are the main computer's own.
    const { accessPolicy } = await f.database
      .selectFrom("devices")
      .select("accessPolicy")
      .where("id", "=", deviceId)
      .executeTakeFirstOrThrow();
    expect(accessPolicy).toMatchObject({ use: true, agents: true, reach: "owner", commands: true });

    // The person allows it afterwards like anything else.
    await saveAccess(f, owner, {
      kind: "plugin",
      pluginId: follows.pluginId,
      source: here,
      rule: "allow",
    });
    expect((await answers()).follows).toBe("allow");
  });
});
