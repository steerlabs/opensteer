import { ofNoCompany } from "./company.test-support.js";
import {
  beforePluginCutover,
  historicalPluginParts,
  resultsThrough,
  withAgentAccessNotices,
} from "./migration-replay.test-support.js";
import { AppHostedDeploymentIdSchema, createId } from "@opensteer/core";
import { randomBytes, randomUUID } from "node:crypto";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { sql, type Kysely, type KyselyPlugin } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createDatabase } from "./connection.js";
import {
  migrateToLatest,
  migrationProvider,
  pluginFinalCutoverMigrationName,
  pluginAccessOffOrAllMigrationName,
  pluginPartsContractMigrationName,
  pluginWorkflowAuthorityMigrationName,
  uiBuildConnectionsMigrationName,
  pluginServerAdmissionMigrationName,
  defaultPluginsMigrationName,
  uiUpdatesMigrationName,
  phoneLayoutsMigrationName,
  directMessagesMigrationName,
  plannedRunnerStopsMigrationName,
  answerAttachmentsMigrationName,
  agentEntityMigrationName,
  uiReviewMigrationName,
  hostPluginsMigrationName,
  browserSourceReconnectMigrationName,
  uiRestoreMigrationName,
  hostedPreviewMigrationName,
  pluginAccountAccessMigrationName,
  taskArrangementMigrationName,
  taskMessageModelMigrationName,
  harnessAuthRefusalMigrationName,
  pluginRulesMigrationName,
  scriptReviewMigrationName,
  taskStartsFreshMigrationName,
  heldRequestStopCauseMigrationName,
  unifiedPhonesMigrationName,
  browserSessionAccountGrantMigrationName,
  taskGroupOrderMigrationName,
  taskGroupPinsMigrationName,
  usageLimitRecoveryMigrationName,
  messagePhaseMigrationName,
  interruptedRunsNotNewsMigrationName,
  builtinPluginToolsMigrationName,
  pluginInstallationsMigrationName,
  builtinToolsContractMigrationName,
  requestReceiptsMigrationName,
  taskGroupsMigrationName,
  hostedBrowserTabsMigrationName,
  attemptAgentHomeMigrationName,
  providerCatalogV2MigrationName,
  devicePermissionRequestsMigrationName,
  mainComputerStatusFeedMigrationName,
  restorePauseMigrationName,
  runStartProofMigrationName,
  guestTabTombstonesMigrationName,
} from "./migrations.js";
import { deviceAccessRulesMigrationName } from "./device-access-rules-migration.js";
import {
  ensureMainComputerRow,
  homeWaitingReason,
  recordLeaseRenewed,
  sealMainComputer,
  unsealMainComputer,
} from "./main-computer-store.js";
import { hostedSource, openHostedAttempt, recordHostedAttempt } from "./plugin-hosted-attempts.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
import { PluginHostingStore } from "./plugin-hosting-store.js";
import { PluginServerStore, type PluginServerDescriptor } from "./plugin-server-store.js";
import { PluginStore, type PluginParts } from "./plugin-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

const digest = "a".repeat(64);
const appId = () => `app_${randomUUID()}`;
const sandbox = {
  deploymentId: "engine-deployment",
  buildId: "engine-build",
  sourceRef: "files",
  sourceCommit: null,
  hasPage: true,
};
const pages = { sha256: digest, sizeBytes: 32 };
const launch = {
  type: "stdio",
  command: "node",
  args: ["index.js"],
  cwd: ".",
  env: {},
  secrets: [],
} as const;
const attach = { type: "streamable-http", url: "http://127.0.0.1:4012/mcp", headers: {} } as const;
const kindValues = ["http", "stdio", "attach", "composite", "package"] as const;
const sealing = (id: string) => ({
  purpose: "local-mcp-server-secrets",
  recordId: id,
  scope: "integration-server",
});
let database: Kysely<DatabaseSchema>;
let home: Awaited<ReturnType<typeof seedPrivatePublisher>>;

const beforeParts = {
  async getMigrations() {
    const migrations = await migrationProvider().getMigrations();
    return Object.fromEntries(
      Object.entries(migrations).filter(([name]) => name <= pluginFinalCutoverMigrationName),
    );
  },
};

// One database migrated up to the parts contract, as the Home that shipped it made it; each case
// starts from its own copy. Migrating it again for every case cost the database several
// CPU-seconds each, which starved the files running beside this one.
let atCutover: TestDatabase;

beforeAll(async () => {
  atCutover = await cloneTestDatabase("host");
  const migrating = ofNoCompany(createDatabase({ connectionString: atCutover.url }));
  try {
    await sql`drop schema public cascade; create schema public`.execute(migrating);
    await migrateToLatest(migrating, beforeParts);
  } finally {
    await migrating.destroy();
  }
});

afterAll(async () => {
  await atCutover?.drop();
});

beforeEach(async (context) => {
  const clone = await cloneTestDatabase("host", { fromSnapshotOf: atCutover });
  database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  context.onTestFinished(async () => {
    try {
      await database.destroy();
    } finally {
      await clone.drop();
    }
  });
  home = await seedPrivatePublisher(database);
});

async function oldPlugin(id: string, source: Record<string, unknown>) {
  await database
    .insertInto("plugins")
    .values({
      id,
      ownerId: home.userId,
      name: id,
      source: jsonValue(source),
      namespace: null,
      description: null,
      threadId: null,
      runId: null,
      creationKey: null,
      originConnectionId: null,
      activeVersion: null,
      activeVersionBase: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .execute();
}

function spec() {
  return { folder: home.agentHome, command: "node index.js", snapshotDigest: digest };
}

async function oldEstate() {
  const vault = new AesGcmSecretVault(
    new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
  );
  const staging = appId();
  await oldPlugin(staging, { kind: "app", serverPreparation: { backendId: staging } });
  const estate = new Map<
    string,
    { kind: (typeof kindValues)[number]; transportId: string; dataKey: string }
  >();
  for (const kind of kindValues) {
    const id = appId();
    const backendServerId = createIntegrationId("server");
    const transportId = kind === "http" ? id : backendServerId;
    const dataKey = `legacy-data-${kind}`;
    const source = {
      kind: kind === "http" ? "app" : kind === "composite" ? "engine" : "package",
      installation: { id: createIntegrationId("installation") },
      computerId: home.runnerId,
      directory: "/tmp/fixture",
    };
    await oldPlugin(id, source);
    const server =
      kind === "http"
        ? ({ kind, source: "package", page: true, spec: spec() } as const)
        : kind === "package"
          ? null
          : {
              kind: kind === "attach" ? ("attach" as const) : ("stdio" as const),
              source: "package" as const,
              page: false as const,
              launch:
                kind === "attach"
                  ? { ...attach }
                  : {
                      ...launch,
                      args: [...launch.args],
                      secrets: [],
                      pluginId: dataKey,
                      packageDigest: digest,
                    },
              dataKey,
              computerId: home.runnerId,
              serverName: "Legacy server",
              backendServerId,
              installationId: source.installation.id,
              snapshotDigest: digest,
            };
    await historicalPluginParts(database)
      .insertInto("pluginVersions")
      .values({
        pluginId: id,
        version: 1,
        sandbox: kind === "composite" ? jsonValue(sandbox) : null,
        pages: kind === "composite" ? jsonValue(pages) : null,
        server: server ? jsonValue(server) : null,
        pageSource: kind === "http" ? "server" : kind === "composite" ? "pages" : null,
        packageDigest: kind === "package" ? digest : null,
        packageFormat: kind === "package" ? "agent-plugins" : null,
        packageManifest:
          kind === "package" ? jsonValue({ name: "skills", skills: ["sample"] }) : null,
        createdByRun: null,
        publishCallerKey: null,
        publishKey: null,
        prunedAt: null,
        createdAt: new Date(),
      })
      .execute();
    await database
      .updateTable("plugins")
      .set({
        latestVersion: 1,
        activeVersion: 1,
        activeVersionBase: 1,
      })
      .where("id", "=", id)
      .execute();
    if (server) {
      await historicalPluginParts(database)
        .insertInto("pluginServers")
        .values({
          pluginId: id,
          version: kind === "stdio" ? null : 1,
          runtimeVersion: kind === "http" ? null : 1,
          runtimeRequested: kind === "stdio",
          runtimeFailed: kind === "attach",
          status: kind === "attach" ? "needs-attention" : "active",
          computerId: home.runnerId,
          port: kind === "http" ? 50321 : null,
          desiredState: kind === "http" ? "running" : "stopped",
          generation: 6,
          lastError: null,
        })
        .execute();
      const sealed = await vault.seal({ TOKEN: dataKey }, sealing(transportId));
      await historicalPluginParts(database)
        .insertInto("pluginServerSecrets")
        .values({
          pluginId: id,
          computerId: home.runnerId,
          sealedRecordId: transportId,
          encryptedPayload: sealed.envelope,
          updatedAt: new Date(),
        })
        .execute();
    }
    if (kind === "composite")
      await database
        .insertInto("pluginAgentSettings")
        .values({
          ownerUserId: home.userId,
          pluginId: id,
          author: "catalog",
          versionAuthors: jsonValue({ [sandbox.deploymentId]: "catalog" }),
        })
        .execute();
    estate.set(id, { kind, transportId, dataKey });
  }
  return { estate, staging, vault };
}

it("upgrades shipped 0157 before recording native and approved server starts", async () => {
  await migrateToLatest(database, {
    async getMigrations() {
      const migrations = await migrationProvider().getMigrations();
      return Object.fromEntries(
        Object.entries(migrations).filter(([name]) => name <= uiBuildConnectionsMigrationName),
      );
    },
  });
  const connectionId = `mcn_${randomUUID()}`;
  await withAgentAccessNotices(database, () =>
    new AgentConnectionStore(database).createToken({
      userId: home.userId,
      connectionId,
      tokenHash: randomBytes(32).toString("hex"),
      label: "Fixture",
      accessMode: "approval-required",
      grant: { scope: "everything" },
    }),
  );
  const native = {
    backend: "mcp",
    generation: 1,
    runnerId: home.runnerId,
    runnerBootId: "fixture-boot",
    runnerConnectionId: "fixture-stream",
    threadId: home.threadId,
    connectionId: null,
    admittedGrantRevision: null,
  } as const;
  await database
    .insertInto("pluginServerAttempts")
    .values([
      { ...native, id: "legacy-native", resourceId: appId(), admittedAccessMode: null },
      { ...native, id: "person", resourceId: appId(), threadId: null, admittedAccessMode: null },
    ])
    .execute();

  const upgrade = await migrateToLatest(database, beforePluginCutover);
  await database
    .insertInto("pluginServerAttempts")
    .values([
      { ...native, id: "native", resourceId: appId(), admittedAccessMode: "auto" },
      {
        ...native,
        id: "approved",
        resourceId: appId(),
        connectionId,
        admittedGrantRevision: 1,
        admittedAccessMode: "approval-required",
      },
    ])
    .execute();
  expect(resultsThrough(runStartProofMigrationName, upgrade.results)).toEqual([
    { migrationName: pluginServerAdmissionMigrationName, direction: "Up", status: "Success" },
    { migrationName: defaultPluginsMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiUpdatesMigrationName, direction: "Up", status: "Success" },
    { migrationName: phoneLayoutsMigrationName, direction: "Up", status: "Success" },
    { migrationName: directMessagesMigrationName, direction: "Up", status: "Success" },
    { migrationName: plannedRunnerStopsMigrationName, direction: "Up", status: "Success" },
    { migrationName: answerAttachmentsMigrationName, direction: "Up", status: "Success" },
    { migrationName: agentEntityMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiReviewMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostPluginsMigrationName, direction: "Up", status: "Success" },
    { migrationName: browserSourceReconnectMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiRestoreMigrationName, direction: "Up", status: "Success" },
    { migrationName: guestTabTombstonesMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostedPreviewMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginAccountAccessMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskArrangementMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskMessageModelMigrationName, direction: "Up", status: "Success" },
    { migrationName: harnessAuthRefusalMigrationName, direction: "Up", status: "Success" },
    { migrationName: deviceAccessRulesMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginRulesMigrationName, direction: "Up", status: "Success" },
    { migrationName: scriptReviewMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskStartsFreshMigrationName, direction: "Up", status: "Success" },
    { migrationName: heldRequestStopCauseMigrationName, direction: "Up", status: "Success" },
    { migrationName: unifiedPhonesMigrationName, direction: "Up", status: "Success" },
    { migrationName: browserSessionAccountGrantMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupsMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupOrderMigrationName, direction: "Up", status: "Success" },
    { migrationName: usageLimitRecoveryMigrationName, direction: "Up", status: "Success" },
    { migrationName: messagePhaseMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupPinsMigrationName, direction: "Up", status: "Success" },
    { migrationName: interruptedRunsNotNewsMigrationName, direction: "Up", status: "Success" },
    { migrationName: builtinPluginToolsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginInstallationsMigrationName, direction: "Up", status: "Success" },
    { migrationName: builtinToolsContractMigrationName, direction: "Up", status: "Success" },
    { migrationName: requestReceiptsMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostedBrowserTabsMigrationName, direction: "Up", status: "Success" },
    { migrationName: attemptAgentHomeMigrationName, direction: "Up", status: "Success" },
    { migrationName: providerCatalogV2MigrationName, direction: "Up", status: "Success" },
    { migrationName: devicePermissionRequestsMigrationName, direction: "Up", status: "Success" },
    { migrationName: mainComputerStatusFeedMigrationName, direction: "Up", status: "Success" },
    { migrationName: restorePauseMigrationName, direction: "Up", status: "Success" },
    { migrationName: runStartProofMigrationName, direction: "Up", status: "Success" },
  ]);
  expect(
    await database
      .selectFrom("pluginServerAttempts")
      .select(["id", "threadId", "connectionId", "admittedAccessMode"])
      .orderBy("id")
      .execute(),
  ).toEqual([
    {
      id: "approved",
      threadId: home.threadId,
      connectionId,
      admittedAccessMode: "approval-required",
    },
    {
      id: "legacy-native",
      threadId: home.threadId,
      connectionId: null,
      admittedAccessMode: "full-access",
    },
    { id: "native", threadId: home.threadId, connectionId: null, admittedAccessMode: "auto" },
    { id: "person", threadId: null, connectionId: null, admittedAccessMode: null },
  ]);
});

it("moves a Stage 5 estate forward, boots again, and decrypts every retained server secret", async () => {
  const { estate, staging, vault } = await oldEstate();
  // What 0189_plugin_final_cutover_contract left of a skills-only package: its installation, with no server. A built-in
  // installation has none either until a device reports an app.
  await sql`insert into integration_installations
    (id, name, title, description, source_kind, trust, manifest, provenance, status, revision)
    values ('iin_skills_only', 'plugin-skills-only', 'Skills only', '', 'plugin',
      'administrator-approved', '{}', '{}', 'active', 1),
      ('iin_built_in', 'built-in-fixture', 'Built in', '', 'built-in', 'built-in', '{}', '{}',
      'active', 1)`.execute(database);
  const [composite] = [...estate].find(([, entry]) => entry.kind === "composite")!;
  await sql`update plugin_agent_settings set access = 'read-only' where plugin_id = ${composite}`.execute(
    database,
  );
  expect(
    resultsThrough(
      runStartProofMigrationName,
      (await migrateToLatest(database, beforePluginCutover)).results,
    ),
  ).toEqual([
    { migrationName: pluginAccessOffOrAllMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginPartsContractMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginWorkflowAuthorityMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiBuildConnectionsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginServerAdmissionMigrationName, direction: "Up", status: "Success" },
    { migrationName: defaultPluginsMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiUpdatesMigrationName, direction: "Up", status: "Success" },
    { migrationName: phoneLayoutsMigrationName, direction: "Up", status: "Success" },
    { migrationName: directMessagesMigrationName, direction: "Up", status: "Success" },
    { migrationName: plannedRunnerStopsMigrationName, direction: "Up", status: "Success" },
    { migrationName: answerAttachmentsMigrationName, direction: "Up", status: "Success" },
    { migrationName: agentEntityMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiReviewMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostPluginsMigrationName, direction: "Up", status: "Success" },
    { migrationName: browserSourceReconnectMigrationName, direction: "Up", status: "Success" },
    { migrationName: uiRestoreMigrationName, direction: "Up", status: "Success" },
    { migrationName: guestTabTombstonesMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostedPreviewMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginAccountAccessMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskArrangementMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskMessageModelMigrationName, direction: "Up", status: "Success" },
    { migrationName: harnessAuthRefusalMigrationName, direction: "Up", status: "Success" },
    { migrationName: deviceAccessRulesMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginRulesMigrationName, direction: "Up", status: "Success" },
    { migrationName: scriptReviewMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskStartsFreshMigrationName, direction: "Up", status: "Success" },
    { migrationName: heldRequestStopCauseMigrationName, direction: "Up", status: "Success" },
    { migrationName: unifiedPhonesMigrationName, direction: "Up", status: "Success" },
    { migrationName: browserSessionAccountGrantMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupsMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupOrderMigrationName, direction: "Up", status: "Success" },
    { migrationName: usageLimitRecoveryMigrationName, direction: "Up", status: "Success" },
    { migrationName: messagePhaseMigrationName, direction: "Up", status: "Success" },
    { migrationName: taskGroupPinsMigrationName, direction: "Up", status: "Success" },
    { migrationName: interruptedRunsNotNewsMigrationName, direction: "Up", status: "Success" },
    { migrationName: builtinPluginToolsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginInstallationsMigrationName, direction: "Up", status: "Success" },
    { migrationName: builtinToolsContractMigrationName, direction: "Up", status: "Success" },
    { migrationName: requestReceiptsMigrationName, direction: "Up", status: "Success" },
    { migrationName: hostedBrowserTabsMigrationName, direction: "Up", status: "Success" },
    { migrationName: attemptAgentHomeMigrationName, direction: "Up", status: "Success" },
    { migrationName: providerCatalogV2MigrationName, direction: "Up", status: "Success" },
    { migrationName: devicePermissionRequestsMigrationName, direction: "Up", status: "Success" },
    { migrationName: mainComputerStatusFeedMigrationName, direction: "Up", status: "Success" },
    { migrationName: restorePauseMigrationName, direction: "Up", status: "Success" },
    { migrationName: runStartProofMigrationName, direction: "Up", status: "Success" },
  ]);
  expect((await migrateToLatest(database, beforePluginCutover)).results).toEqual([]);
  expect(
    await database
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationInstallations")
      .select("id")
      .where("id", "in", ["iin_skills_only", "iin_built_in"] as never)
      .execute(),
  ).toEqual([{ id: "iin_built_in" }]);
  expect(
    await database
      .selectFrom("pluginAgentSettings")
      .select("decision")
      .where("ownerUserId", "=", home.userId)
      .where("pluginId", "=", composite)
      .executeTakeFirst(),
  ).toEqual({ decision: "allow" });
  expect(
    (await sql`select tgname from pg_trigger where tgname='default_installation'`.execute(database))
      .rows,
  ).toEqual([]);
  expect(
    await database
      .selectFrom("pluginServers")
      .select("pluginId")
      .whereRef("pluginId", "!=", "installationId")
      .execute(),
  ).toEqual([]);
  for (const [id, { kind }] of estate) {
    const { source } = await database
      .selectFrom("plugins")
      .select("source")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(source.origin).toBe(
      kind === "http" ? "files" : kind === "composite" ? "catalog" : "package",
    );
  }
  // The current stores need the installation schema. None of these fixtures has a catalog digest.
  await migrateToLatest(database);
  const stores = new PluginStore(database);
  const servers = new PluginServerStore(database);
  expect(await stores.owner(staging)).toBeNull();
  expect(
    await database
      .selectFrom("plugins")
      .select("id")
      .where("ownerId", "=", home.userId)
      .where("deleting", "=", false)
      .execute(),
  ).toHaveLength(estate.size);
  for (const [id, { kind, transportId, dataKey }] of estate) {
    const plugin = await stores.get(home.userId, id);
    expect(plugin).toBeTruthy();
    expect(plugin?.source).not.toHaveProperty("kind");
    expect(plugin?.source).not.toHaveProperty("computerId");
    expect(plugin?.source).not.toHaveProperty("installation");
    expect(plugin?.source.origin).toBe("agent");
    if (kind === "package") {
      expect(plugin?.version?.packageManifest).toEqual({ name: "skills", skills: ["sample"] });
      expect(plugin?.version?.server).toBeNull();
      continue;
    }
    const descriptor = plugin?.version?.server;
    expect(descriptor?.kind).toBe(
      kind === "http" ? "start" : kind === "attach" ? "attach" : "launch",
    );
    expect(descriptor).not.toHaveProperty("installationId");
    expect(descriptor).not.toHaveProperty("backendServerId");
    if (kind !== "http") expect(descriptor).toMatchObject({ dataKey, transportId });
    if (kind === "stdio")
      expect(plugin?.placement).toMatchObject({
        desiredState: "running",
        version: 1,
        generation: 6,
      });
    if (kind === "attach")
      expect(plugin?.placement?.lastError).toBe("The previous server start failed.");
    if (kind === "composite")
      // It was called the catalog's, but nothing here says what was installed, so its code counts
      // as an agent's.
      expect(plugin).toMatchObject({
        author: "agent",
        version: { sandbox, pages, author: "agent" },
      });
    const sealed = await servers.readSecrets(
      home.userId,
      id,
      home.runnerId,
      descriptor?.transportId ?? id,
    );
    expect(sealed).toBeInstanceOf(Buffer);
    await expect(vault.open(sealed!, sealing(transportId))).resolves.toEqual({ TOKEN: dataKey });
  }
  const columns = await database.introspection.getTables();
  expect(
    columns.find(({ name }) => name === "plugin_servers")?.columns.map(({ name }) => name),
  ).not.toEqual(
    expect.arrayContaining(["runtime_requested", "runtime_version", "approved_launch_digest"]),
  );
});

it.each([
  ["staging plugin has an open server attempt", "attempt"],
  ["unknown server kind", "kind"],
  ["launch or attach version has no backend server ID", "alias"],
  ["placement owns a missing server attempt", "owner"],
  ["server secret has an unknown sealing ID", "secret"],
  ["a setting, grant, tab or transcript references a staging plugin", "setting"],
  ["a setting, grant, tab or transcript references a staging plugin", "grant"],
] as const)("rejects %s (%s) before moving or deleting data", async (message, defect) => {
  const { estate, staging } = await oldEstate();
  const stdio = [...estate].find(([, entry]) => entry.kind === "stdio")![0];
  if (defect === "attempt" || defect === "grant") {
    const connectionId = `mcn_${randomUUID()}`;
    await withAgentAccessNotices(database, () =>
      new AgentConnectionStore(database).createToken({
        userId: home.userId,
        connectionId,
        tokenHash: randomBytes(32).toString("hex"),
        label: "Fixture",
        accessMode: "auto",
        grant: { scope: "everything" },
      }),
    );
    if (defect === "attempt")
      await database
        .insertInto("pluginServerAttempts")
        .values({
          id: randomUUID(),
          connectionId,
          admittedGrantRevision: 1,
          admittedAccessMode: "auto",
          threadId: null,
          resourceId: staging,
          backend: "http",
          generation: 1,
          runnerId: home.runnerId,
          runnerBootId: "legacy-boot",
          runnerConnectionId: "legacy-stream",
        })
        .execute();
    else
      await database
        .updateTable("agentConnections")
        .set({
          grant: jsonValue({
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "plugin",
                access: "read-write",
                target: { kind: "installed", pluginId: staging },
              },
            ],
          }),
        })
        .where("id", "=", connectionId)
        .execute();
  } else if (defect === "kind" || defect === "alias") {
    await sql`update plugin_versions set server = ${
      defect === "kind"
        ? sql`jsonb_set(server, '{kind}', '"unknown"')`
        : sql`server - 'backendServerId'`
    }
      where plugin_id = ${stdio}`.execute(database);
  } else if (defect === "owner") {
    await historicalPluginParts(database)
      .updateTable("pluginServers")
      .set({ runtimeOwnerAttemptId: "missing-attempt" })
      .where("pluginId", "=", stdio)
      .execute();
  } else if (defect === "secret") {
    await database
      .updateTable("pluginServerSecrets")
      .set({ sealedRecordId: "wrong-seal-id" })
      .where("pluginId", "=", stdio)
      .execute();
  } else {
    await sql`insert into plugin_agent_settings (owner_user_id,plugin_id,author,access,version_authors)
      values (${home.userId},${staging},'agent','off','{}')`.execute(database);
  }
  const before = await database.selectFrom("plugins").selectAll().orderBy("id").execute();
  const versions = await database
    .selectFrom("pluginVersions")
    .selectAll()
    .orderBy("pluginId")
    .execute();
  await expect(migrateToLatest(database, beforePluginCutover)).rejects.toMatchObject({
    cause: { message: `Plugin parts: ${message}` },
  });
  expect(await database.selectFrom("plugins").selectAll().orderBy("id").execute()).toEqual(before);
  expect(
    await database.selectFrom("pluginVersions").selectAll().orderBy("pluginId").execute(),
  ).toEqual(versions);
  const ledger =
    await sql`select 1 from kysely_migration where name = ${pluginPartsContractMigrationName}`.execute(
      database,
    );
  expect(ledger.rows).toEqual([]);
});

function start(): PluginServerDescriptor {
  return { kind: "start", spec: spec() };
}

function sandboxFor(key: string) {
  return { ...sandbox, deploymentId: `engine-deployment-${key}` };
}

async function publication(
  key: string,
  name: string,
  parts: PluginParts,
  pluginId?: string,
  author?: "catalog" | "agent",
) {
  const store = new PluginStore(database);
  const server = new PluginServerStore(database);
  const selection = { ownerId: home.userId, callerKey: home.userId, publishKey: key, name };
  const reserve = await store.reserve({
    ...selection,
    ...(pluginId ? { pluginId } : {}),
  });
  if (reserve.kind === "replay") return reserve.receipt;
  const staged = parts.server
    ? await server.stage({
        ownerId: home.userId,
        pluginId: reserve.pluginId,
        computerId: home.runnerId,
        descriptor: parts.server,
        version: reserve.nextVersion,
      })
    : undefined;
  return commitPersonalMutation(database, (tx) =>
    store.commitVersion(tx, {
      ...selection,
      ...parts,
      ...(parts.sandbox ? { sandbox: sandboxFor(key) } : {}),
      ...(author ? { author } : {}),
      ...reserve,
      ...(staged
        ? {
            stagedServer: {
              computerId: staged.computerId,
              generation: staged.generation,
              tools: [],
            },
          }
        : {}),
    }),
  );
}

it("reads a version's author by its number and by the engine deployment that names it", async () => {
  await migrateToLatest(database);
  const authors = new PluginAgentStore(database);
  const parts = { sandbox, pageSource: "sandbox" } as const;
  const catalog = await publication("authored-catalog", "Authored", parts, undefined, "catalog");
  const { pluginId } = catalog;
  const agent = await publication("authored-agent", "Authored", parts, pluginId, "agent");
  expect(agent.version).toBe(catalog.version + 1);
  const read = await authors.versionAuthors(home.userId, [
    { pluginId, version: catalog.version },
    { pluginId, version: "engine-deployment-authored-catalog" },
    { pluginId, version: agent.version },
    { pluginId, version: "engine-deployment-authored-agent" },
    // Neither a number this plugin has nor a deployment of it: no author is invented.
    { pluginId, version: 99 },
    { pluginId, version: "engine-deployment-of-another-plugin" },
  ]);
  expect(Object.fromEntries(read)).toEqual({
    [`${pluginId}\u0000${catalog.version}`]: "catalog",
    [`${pluginId}\u0000engine-deployment-authored-catalog`]: "catalog",
    [`${pluginId}\u0000${agent.version}`]: "agent",
    [`${pluginId}\u0000engine-deployment-authored-agent`]: "agent",
  });
  // The list names who wrote the version that is active, not whoever wrote last.
  const plugins = new PluginStore(database);
  const listed = async () =>
    (await plugins.inventoryPage(home.userId, { limit: 10 })).items.find(
      ({ id }) => id === pluginId,
    )?.author;
  expect(await listed()).toBe("agent");
  await commitPersonalMutation(database, (tx) =>
    plugins.activateVersion(tx, {
      ownerId: home.userId,
      pluginId,
      version: catalog.version,
      expectedVersion: agent.version,
    }),
  );
  expect(await listed()).toBe("catalog");
});

it("commits seven part combinations and adds or drops parts without changing identity, KV or receipts", async () => {
  await migrateToLatest(database);
  const plugins = new PluginStore(database);
  const hosting = new PluginHostingStore(database);
  const combinations = [
    { pages, pageSource: "pages" },
    { sandbox, pageSource: "sandbox" },
    { server: start(), pageSource: "server" },
    { pages, sandbox, pageSource: "pages" },
    { pages, server: start(), pageSource: "pages" },
    { sandbox, server: start(), pageSource: "sandbox" },
    { pages, sandbox, server: start(), pageSource: "pages" },
  ] as const;
  const installed = [];
  for (const [index, parts] of combinations.entries()) {
    const receipt = await publication(`publish-${index}`, `Plugin ${index}`, parts);
    installed.push(receipt.pluginId);
    expect(await publication(`publish-${index}`, `Plugin ${index}`, parts)).toEqual(receipt);
    expect((await plugins.get(home.userId, receipt.pluginId))?.version).toMatchObject({
      version: 1,
      sandbox: "sandbox" in parts ? sandboxFor(`publish-${index}`) : null,
      pages: "pages" in parts ? pages : null,
      server: "server" in parts ? parts.server : null,
      pageSource: parts.pageSource,
    });
  }
  const id = installed[0]!;
  await hosting.kvSet(home.userId, id, "retained", 42);
  await publication("add-sandbox", "Plugin 0", { sandbox, pages, pageSource: "pages" }, id);
  await publication(
    "add-server",
    "Plugin 0",
    { sandbox, server: start(), pageSource: "server" },
    id,
  );
  await publication(
    "switch-server",
    "Plugin 0",
    {
      sandbox,
      server: { kind: "launch", launch: { ...launch, args: ["index.js"], secrets: [] } },
      pageSource: "sandbox",
    },
    id,
  );
  const dropped = await publication("drop-server", "Plugin 0", { pages, pageSource: "pages" }, id);
  expect(dropped.retiredServer?.descriptor?.kind).toBe("launch");
  expect((await plugins.versions(home.userId, id)).map(({ version }) => version)).toEqual([
    5, 4, 3, 2, 1,
  ]);
  expect(await hosting.kvGet(home.userId, id, "retained")).toMatchObject({ value: 42 });
  expect((await plugins.inventoryPage(home.userId, { limit: 20 })).items).toHaveLength(7);
  expect(await plugins.referencedDigests()).toEqual({ html: [digest], blobs: [] });
});

it("waits for the main computer before pinning or starting a shared app publish", async () => {
  await migrateToLatest(database);
  const { pluginId, version } = await publication("shared-follow", "Shared", {
    pages,
    pageSource: "pages",
  });
  const operationId = randomUUID();
  const publish = () =>
    recordHostedAttempt(
      database,
      { kind: "person", ownerId: home.userId },
      {
        pluginId,
        operationId,
        source: {
          pluginId,
          version,
          kind: "static",
          snapshotDigest: digest,
          archiveSha256: digest,
        },
      },
    );
  await ensureMainComputerRow(database);
  await expect(publish()).rejects.toMatchObject({
    reason: homeWaitingReason,
    standing: "waiting-to-confirm",
  });
  await recordLeaseRenewed(database, {
    renewedAt: new Date(),
    leaseUntil: new Date(Date.now() + 60_000),
  });
  await sealMainComputer(database, { transferId: "move", at: new Date() });
  await expect(publish()).rejects.toMatchObject({ reason: homeWaitingReason, standing: "moving" });
  expect(await hostedSource(database, pluginId, version)).toBeUndefined();
  expect(await openHostedAttempt(database, pluginId)).toBeUndefined();
  await unsealMainComputer(database, "move");
  await expect(publish()).resolves.toMatchObject({ replayed: false, attempt: { id: operationId } });
  await expect(publish()).resolves.toMatchObject({ replayed: true, attempt: { id: operationId } });
});

it("shares a sandbox and pages version, keeps its cloud link through a sandbox-only publish until the person revokes it, and activates a retired start placement", async () => {
  await migrateToLatest(database);
  const store = new PluginStore(database);
  const hosting = new PluginHostingStore(database);
  const ownerId = home.userId;
  const first = await publication("shared-version", "Shared", {
    sandbox,
    pages,
    server: start(),
    pageSource: "pages",
  });
  const pluginId = first.pluginId;
  const now = new Date();
  await hosting.upsertHostedDeployment(ownerId, pluginId, {
    deploymentId: AppHostedDeploymentIdSchema.parse(`had_${randomUUID()}`),
    kind: "static",
    status: "live",
    url: "https://hosted.example.invalid",
    live: { sourceVersion: first.version, deployedAt: now },
    operation: null,
    failure: null,
    persistentData: false,
    envKeys: [],
    unsharedAt: null,
    cleanupAt: null,
    archivedAt: null,
    updatedAt: now,
  });
  const grant = (key: string) =>
    hosting.grantAccess({
      ownerId,
      pluginId,
      kind: "link",
      expiresAt: null,
      externalLink: "https://hosted.example.invalid/link",
      identity: {
        requestedBy: ownerId,
        idempotencyKey: key,
        type: "plugins.share.grant",
        request: { pluginId },
        authoritySource: { kind: "user-session", userId: ownerId },
      },
    });
  const link = await grant("new-share");
  // A link the Home itself served, as an earlier release wrote it: it has no cloud address.
  const local = randomUUID();
  await database
    .insertInto("pluginAccess")
    .values({
      id: local,
      pluginId,
      kind: "link",
      grantedBy: JSON.stringify({ kind: "user-session", userId: ownerId }) as never,
      createdAt: now,
      expiresAt: null,
      externalLink: null,
    })
    .execute();
  expect(await store.get(ownerId, pluginId)).toMatchObject({
    shared: true,
    hosted: { status: "live" },
  });
  const replacement = await publication(
    "sandbox-ui",
    "Shared",
    { sandbox, pageSource: "sandbox" },
    pluginId,
  );
  // The page can no longer be shared: the Home's own link ends, and no new one is made. The
  // cloud copy is a version the person shipped, so its link stays listed until they end it.
  expect(replacement.revokedAccess).toEqual([local]);
  expect(await hosting.access(ownerId, [pluginId])).toMatchObject([
    { id: link.accessId, externalLink: "https://hosted.example.invalid/link" },
  ]);
  expect(await store.get(ownerId, pluginId)).toMatchObject({
    shared: true,
    hosted: { status: "live" },
  });
  await expect(grant("private-share")).rejects.toMatchObject({
    code: "not_found",
    message: "That item is unavailable.",
  });
  expect(
    await hosting.revokeAccess({
      ownerId,
      pluginId,
      accessId: link.accessId,
      identity: {
        requestedBy: ownerId,
        idempotencyKey: "end-share",
        type: "plugins.share.revoke",
        request: { pluginId, accessId: link.accessId },
        authoritySource: { kind: "user-session", userId: ownerId },
      },
    }),
  ).toEqual({ revoked: [link.accessId] });
  expect(await hosting.access(ownerId, [pluginId])).toEqual([]);
  expect(await store.get(ownerId, pluginId)).toMatchObject({ shared: false });
  const activation = await commitPersonalMutation(database, (tx) =>
    store.activateVersion(tx, {
      ownerId,
      pluginId,
      version: first.version,
      expectedVersion: replacement.version,
    }),
  );
  expect(activation.version).toBe(1);
  expect((await store.get(ownerId, pluginId))?.placement).toMatchObject({
    version: 1,
    desiredState: "stopped",
    retired: false,
    port: expect.any(Number),
  });
  expect(await hosting.access(ownerId, [pluginId])).toEqual([]);
});

it("keeps the active placement during staging and fences a lost stage until exact stop evidence", async () => {
  await migrateToLatest(database);
  const current = await publication("first", "Server", { server: start(), pageSource: "server" });
  const owner = home.userId;
  const pluginId = current.pluginId;
  const store = new PluginServerStore(database);
  const oldPlacement = (await store.get(owner, pluginId))!;
  const stream = {
    backend: "http" as const,
    resourceId: pluginId,
    runnerId: home.runnerId,
    runnerBootId: "stage-boot",
    runnerConnectionId: "stage-stream",
  };
  let attemptId = "";
  const staged = await store.stage({
    ownerId: owner,
    pluginId,
    computerId: home.runnerId,
    descriptor: start(),
    handoff: async (tx, placement) => {
      attemptId = await store.recordHandoff(tx, { ...stream, generation: placement.generation });
    },
  });
  const exact = { ...stream, generation: staged.generation };
  expect(await store.get(owner, pluginId)).toMatchObject({
    version: oldPlacement.version,
    generation: oldPlacement.generation,
    port: oldPlacement.port,
    staged: { generation: staged.generation, port: oldPlacement.port },
  });
  expect(await store.validateHandoff(exact, attemptId)).toBe(true);
  expect(await store.canFetchSnapshot(exact, digest)).toBe(true);
  expect(await store.canFetchSnapshot({ ...exact, runnerConnectionId: "other" }, digest)).toBe(
    false,
  );
  const sibling = await database.transaction().execute((tx) => store.recordHandoff(tx, exact));
  await store.confirmAttempt(sibling);
  expect((await store.attempts({ pluginId })).map(({ id }) => id)).toEqual([attemptId]);
  await store.recordContactLost(attemptId);
  expect(await store.validateHandoff(exact, attemptId)).toBe(false);
  expect(await store.finishStage(pluginId, staged.generation, { confirmed: true })).toBe(false);
  expect(await store.fenceAttempt(exact, "stop")).toBe(true);
  expect((await store.get(owner, pluginId))?.staged?.fenced).toBe(true);
  await expect(
    database.transaction().execute((tx) =>
      store.promoteStage(tx, pluginId, 2, {
        computerId: staged.computerId,
        generation: staged.generation,
        tools: [],
      }),
    ),
  ).rejects.toMatchObject({ code: "conflict" });
  await store.confirmStop(exact, true);
  expect(await store.finishStage(pluginId, staged.generation, { confirmed: true })).toBe(true);
  const restored = await store.setDesiredState({
    ownerId: owner,
    pluginId,
    expectedGeneration: oldPlacement.generation,
    desiredState: "running",
  });
  expect(restored.generation).toBeGreaterThan(staged.generation);
  expect(restored.version).toBe(1);
});

it("keeps approved tools and their definitions while a placement is stopped or fenced", async () => {
  await migrateToLatest(database);
  const { pluginId } = await publication("tools", "Available tools", {
    server: start(),
    pageSource: "server",
  });
  const ownerId = home.userId;
  const servers = new PluginServerStore(database);
  const placement = (await servers.get(ownerId, pluginId))!;
  const definitions = { Query: { type: "string" } };
  const tool = {
    id: createIntegrationId("tool"),
    name: "search",
    title: "Search",
    description: "Search saved documents",
    annotations: { readOnlyHint: true },
    connectionId: null,
    status: "active" as const,
    inputSchema: { type: "object", properties: { query: { $ref: "#/$defs/Query" } } },
    outputSchema: null,
  };
  await commitPersonalMutation(database, (tx) =>
    servers.replaceTools(tx, placement, pluginId, {
      tools: [tool],
      definitions,
    }),
  );
  const [original] = await servers.tools(ownerId, pluginId);
  expect(original).toMatchObject({
    id: tool.id,
    annotations: tool.annotations,
    definitionNames: ["Query"],
  });
  const stopped = await servers.setDesiredState({
    ownerId,
    pluginId,
    expectedGeneration: placement.generation,
    desiredState: "stopped",
  });
  expect(await servers.tools(ownerId, pluginId)).toEqual([
    { ...original, generation: stopped.generation },
  ]);
  expect(await servers.toolDefinitions(ownerId, pluginId, 1, stopped.generation)).toEqual(
    definitions,
  );
  const stream = {
    backend: "http" as const,
    resourceId: pluginId,
    runnerId: home.runnerId,
    runnerBootId: "tool-boot",
    runnerConnectionId: "tool-stream",
  };
  let attemptId = "";
  const started = await servers.setDesiredState({
    ownerId,
    pluginId,
    expectedGeneration: stopped.generation,
    desiredState: "running",
    handoff: async (tx, current) => {
      attemptId = await servers.recordHandoff(tx, { ...stream, generation: current.generation });
    },
  });
  const attempt = { ...stream, generation: started.generation };
  expect(await servers.fenceAttempt(attempt, "preserve")).toBe(true);
  expect(await servers.get(ownerId, pluginId)).toMatchObject({ desiredState: "running" });
  expect(await servers.validateHandoff(attempt, attemptId)).toBe(false);
  expect(await servers.finishStart(pluginId, started.generation, { tools: [], attemptId })).toBe(
    false,
  );
  expect(await servers.fenceAttempt(attempt, "stop")).toBe(true);
  const fenced = (await servers.get(ownerId, pluginId))!;
  expect(fenced.desiredState).toBe("stopped");
  expect(await servers.tools(ownerId, pluginId)).toEqual([
    { ...original, generation: fenced.generation },
  ]);
  expect(await servers.toolDefinitions(ownerId, pluginId, 1, fenced.generation)).toEqual(
    definitions,
  );
  const discovered = await servers.setDesiredState({
    ownerId,
    pluginId,
    expectedGeneration: fenced.generation,
    desiredState: "running",
  });
  await expect(servers.finishStart(pluginId, discovered.generation, { tools: [] })).resolves.toBe(
    true,
  );
  expect(await servers.tools(ownerId, pluginId)).toEqual([]);
});

it("rolls the deletion mark back with the outer engine transaction and lists pending deletions after commit", async () => {
  await migrateToLatest(database);
  const { pluginId } = await publication("remove-with-engine", "Removal", {
    sandbox,
    pageSource: "sandbox",
  });
  const owner = home.userId;
  const store = new PluginStore(database);
  const rollback = new Error("The engine aborted removal");
  await expect(
    commitPersonalMutation(database, async (tx) => {
      const bound = new PluginStore(tx);
      await bound.markDeleting(owner, pluginId);
      expect(await bound.get(owner, pluginId)).toBeNull();
      expect(await bound.deleting(owner)).toEqual([pluginId]);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(await store.get(owner, pluginId)).toMatchObject({ id: pluginId });
  expect(await store.deleting(owner)).toEqual([]);
  await commitPersonalMutation(database, (tx) => new PluginStore(tx).markDeleting(owner, pluginId));
  expect(await store.get(owner, pluginId)).toBeNull();
  expect(await store.deleting(owner)).toEqual([pluginId]);
  expect(await store.remove(owner, pluginId)).toBe(true);
  expect(await store.deleting(owner)).toEqual([]);
});

it("moves a package skill switch to the canonical plugin ID and keeps its disabled revision", async () => {
  const { estate } = await oldEstate();
  const [pluginId] = [...estate].find(([, entry]) => entry.kind === "package")!;
  const owner = home.userId;
  const packageId = createIntegrationId("installation");
  const previous = { kind: "plugin", pluginId: packageId } as const;
  const target = { kind: "plugin", pluginId } as const;
  const key = (id: string) => JSON.stringify(["plugin", id]);
  await sql`update plugins set source = source || jsonb_build_object('packageId', ${packageId}::text)
    where id = ${pluginId}`.execute(database);
  // Before the one plugin system, a package's switch was kept beside the skills'.
  await database
    .withTables<{ pluginOwnerSettings: Record<string, unknown> }>()
    .insertInto("pluginOwnerSettings")
    .values({
      ownerUserId: owner,
      targetKey: key(packageId),
      target: previous,
      enabled: false,
      revision: 4,
    })
    .execute();

  await migrateToLatest(database, beforePluginCutover);
  expect((await migrateToLatest(database, beforePluginCutover)).results).toEqual([]);
  expect(await database.selectFrom("pluginOwnerSettings").selectAll().execute()).toEqual([
    { ownerUserId: owner, targetKey: key(pluginId), target, enabled: false, revision: 4 },
  ]);
});

it("pins a migrated package by its plugin ID while its manifest is active and enabled", async () => {
  const { estate } = await oldEstate();
  const [pluginId] = [...estate].find(([, entry]) => entry.kind === "package")!;
  await migrateToLatest(database);
  const store = new PluginStore(database);
  const owner = home.userId;
  const expected = [{ id: pluginId, name: "Pinned skills", digest }];
  await database
    .updateTable("plugins")
    .set({ name: "Pinned skills", source: jsonValue({ origin: "package" }) })
    .where("id", "=", pluginId)
    .execute();

  expect(await store.packages(owner)).toEqual(expected);
  expect(await store.packages(createId("user"))).toEqual([]);

  const version = database.updateTable("pluginVersions").where("pluginId", "=", pluginId);
  await version.set({ packageManifest: null }).execute();
  expect(await store.packages(owner)).toEqual([]);
  await version
    .set({
      packageManifest: jsonValue({ name: "skills", skills: ["sample"] }),
      prunedAt: new Date(),
    })
    .execute();
  expect(await store.packages(owner)).toEqual([]);
  await version.set({ prunedAt: null }).execute();

  const replacement = await publication(
    "replace-skills",
    "Pinned skills",
    { pages, pageSource: "pages" },
    pluginId,
  );
  await version
    .set({ packageManifest: jsonValue({ name: "skills", skills: ["sample"] }) })
    .where("version", "=", replacement.version)
    .execute();
  expect(await store.packages(owner)).toEqual([]);
  await commitPersonalMutation(database, (tx) =>
    store.activateVersion(tx, {
      ownerId: owner,
      pluginId,
      version: 1,
      expectedVersion: replacement.version,
    }),
  );
  expect(await store.packages(owner)).toEqual(expected);

  await database
    .updateTable("pluginAgentSettings")
    .set({ decision: "refuse" })
    .where("ownerUserId", "=", owner)
    .where("pluginId", "=", pluginId)
    .execute();
  expect(await store.packages(owner)).toEqual([]);
  await database
    .updateTable("pluginAgentSettings")
    .set({ decision: "allow" })
    .where("ownerUserId", "=", owner)
    .where("pluginId", "=", pluginId)
    .execute();
  await store.markDeleting(owner, pluginId);
  expect(await store.packages(owner)).toEqual([]);
});

it("reads only the owner's active enabled sandbox deployment in one SQL statement", async () => {
  await migrateToLatest(database);
  const owner = home.userId;
  const key = "active-sandbox";
  const { pluginId, version, activationGeneration } = await publication(key, "Sandbox", {
    sandbox,
    pageSource: "sandbox",
  });
  let statements = 0;
  const counter: KyselyPlugin = {
    transformQuery({ node }) {
      statements++;
      return node;
    },
    async transformResult({ result }) {
      return result;
    },
  };
  const store = new PluginStore(database.withPlugin(counter));
  const read = async (user = owner, id = pluginId) => {
    statements = 0;
    const result = await store.activeSandbox(user, id);
    expect(statements).toBe(1);
    return result;
  };
  const expected = { version, deploymentId: sandboxFor(key).deploymentId, activationGeneration };

  expect(await read()).toEqual(expected);
  expect(await read(createId("user"))).toBeNull();
  expect(await read(owner, appId())).toBeNull();
  await database
    .updateTable("pluginAgentSettings")
    .set({ decision: "refuse" })
    .where("ownerUserId", "=", owner)
    .where("pluginId", "=", pluginId)
    .execute();
  expect(await read()).toBeNull();
  await database
    .updateTable("pluginAgentSettings")
    .set({ decision: "allow" })
    .where("ownerUserId", "=", owner)
    .where("pluginId", "=", pluginId)
    .execute();
  const replacement = await publication(
    "replace-sandbox",
    "Sandbox",
    { pages, pageSource: "pages" },
    pluginId,
  );
  expect(await read()).toBeNull();
  const plugins = new PluginStore(database);
  const restored = await commitPersonalMutation(database, (tx) =>
    plugins.activateVersion(tx, {
      ownerId: owner,
      pluginId,
      version,
      expectedVersion: replacement.version,
    }),
  );
  expect(restored.activationGeneration).toBeGreaterThan(activationGeneration);
  expect(await read()).toEqual({
    ...expected,
    activationGeneration: restored.activationGeneration,
  });
  await plugins.markDeleting(owner, pluginId);
  expect(await read()).toBeNull();
});

it("reads 300 placed plugins in a single SQL statement, pages by keyset and caps the complete owner's inventory", async () => {
  await migrateToLatest(database);
  await database.transaction().execute(async (tx) => {
    await sql`insert into plugins (id, owner_id, name, source, latest_version, active_version, created_at, updated_at)
    select 'fixture-' || g, ${home.userId}, 'Fixture ' || lpad(g::text, 3, '0'), '{"origin":"files"}', 1, 1, now(), now()
    from generate_series(1, 300) g`.execute(tx);
    await sql`insert into plugin_versions (plugin_id, version, pages, page_source, server, created_at)
    select id, 1, case when right(id, 1) = '1' then '{"sha256":"digest","sizeBytes":1}'::jsonb end,
      case when right(id, 1) = '1' then 'pages' end,
      '{"kind":"attach","launch":{"type":"streamable-http","url":"http://127.0.0.1:1234","headers":{}}}'::jsonb ||
        case when id = 'fixture-1' then '{"transportId":"legacy-server"}'::jsonb else '{}'::jsonb end, now()
    from plugins`.execute(tx);
    // One server is on a second computer, not the Home's own.
    await sql`insert into runners select (jsonb_populate_record(runner, ${JSON.stringify({
      id: "second-computer",
      name: "Second computer",
      kind: "local",
      public_key_fingerprint: "second-fingerprint",
      enrollment_token_hash: "second-enrollment",
    })}::jsonb)).* from runners runner where runner.id = ${home.runnerId}`.execute(tx);
    await sql`insert into plugin_servers (installation_id, plugin_id, computer_id, version, generation, desired_state)
    select id, id, case when id = 'fixture-2' then 'second-computer' else ${home.runnerId} end, 1, 3,
      'running' from plugins`.execute(tx);
  });
  let statements = 0;
  const counter: KyselyPlugin = {
    transformQuery({ node }) {
      statements++;
      return node;
    },
    async transformResult({ result }) {
      return result;
    },
  };
  const store = new PluginStore(database.withPlugin(counter));
  const all = await store.inventoryPage(home.userId, { limit: 300 });
  expect(statements).toBe(1);
  expect(all.items).toHaveLength(300);
  expect(all.items.find(({ id }) => id === "fixture-1")?.transportId).toBe("legacy-server");
  expect(all.items.find(({ id }) => id === "fixture-2")?.transportId).toBeNull();
  expect(
    all.items.every(
      ({ id, placement, server }) =>
        server &&
        placement?.computerId === (id === "fixture-2" ? "second-computer" : home.runnerId),
    ),
  ).toBe(true);
  // A page is on its server's computer.
  expect(all.items.every((item) => item.pageComputerId === item.placement?.computerId)).toBe(true);
  const page = await store.inventoryPage(home.userId, { limit: 10 });
  await publication("insert-before-cursor", "A fixture", { pages, pageSource: "pages" });
  // With no server, it is on the Home's own computer.
  await sql`update personal_settings set agent_home_computer_id = 'second-computer'`.execute(
    database,
  );
  expect((await store.inventoryPage(home.userId, { limit: 1 })).items).toMatchObject([
    { name: "A fixture", placement: null, pageComputerId: "second-computer" },
  ]);
  expect(
    (await store.inventoryPage(home.userId, { limit: 1, pluginIds: ["fixture-1"] })).items,
  ).toMatchObject([{ pageComputerId: home.runnerId }]);
  const after = await store.inventoryPage(home.userId, { limit: 10, cursor: page.nextCursor! });
  expect(after.items.map(({ id }) => id)).toEqual(all.items.slice(10, 20).map(({ id }) => id));
  const pagesOnly = await store.inventoryPage(home.userId, {
    limit: 100,
    hasPage: true,
    query: "Fixture 0",
  });
  expect(pagesOnly.items.map(({ id }) => id)).toEqual([
    "fixture-1",
    "fixture-11",
    "fixture-21",
    "fixture-31",
    "fixture-41",
    "fixture-51",
    "fixture-61",
    "fixture-71",
    "fixture-81",
    "fixture-91",
  ]);
  await sql`insert into plugins (id, owner_id, name, source, created_at, updated_at)
    select 'draft-' || g, ${home.userId}, 'Draft', '{"origin":"catalog"}', now(), now() from generate_series(1, 199) g`.execute(
    database,
  );
  await expect(
    store.reserve({
      ownerId: home.userId,
      name: "Too many",
      callerKey: "inventory",
      publishKey: "overflow",
    }),
  ).rejects.toMatchObject({ code: "resource_exhausted" });
});
