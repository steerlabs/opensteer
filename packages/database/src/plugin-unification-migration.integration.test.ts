import { ofNoCompany } from "./company.test-support.js";
import {
  beforePluginCutover,
  historicalPluginSchema,
  resultsThrough,
  withAgentAccessNotices,
} from "./migration-replay.test-support.js";
import { randomUUID } from "node:crypto";
import { AgentGrantSchema, AppIdSchema, createId, type AppBundleManifest } from "@opensteer/core";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { sql, type Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createDatabase } from "./connection.js";
import { deviceAccessRulesMigrationName } from "./device-access-rules-migration.js";
import { getSelfDeviceId } from "./device-inventory-store.js";
import {
  migrateToLatest,
  migrationProvider,
  pluginConnectionsMigrationName,
  pluginRegistryMigrationName,
  pluginServerCutoverMigrationName,
  pluginHostedVersionsMigrationName,
  pluginFinalCutoverMigrationName,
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
  guestTabTombstonesMigrationName,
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
} from "./migrations.js";
import { PluginStore } from "./plugin-store.js";
import { PluginServerStore } from "./plugin-server-store.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { emptyPublicSchema } from "./released-home.test-support.js";
import { admitExecution, agentOperationGrantTarget, authorizeTarget } from "./resource-access.js";
import { enrollTestRunner } from "./store.integration.test-support.js";
import { OpensteerStore, personalComputerGrant } from "./store.js";
import type { DatabaseSchema, PrePluginTables } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
import { templateDatabasePool } from "./test-database-admin.test-support.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

const appId = () => AppIdSchema.parse(`app_${randomUUID()}`);
/** An agent session's id, from before 0201_agent_entity_contract ended sessions. */
const legacySessionId = () => `ags_${randomUUID()}`;
const sha = "a".repeat(64);
const otherSha = "b".repeat(64);
const archivedAt = new Date("2026-10-02T00:00:00Z");
const publishedAt = new Date("2026-10-03T00:00:00Z");

// Two starting points migrated once per file: before 0185_plugin_registry (for Stage 4 and full
// cutover tests) and Stage 4 with the shared final-cutover fixture already seeded (for the 31
// Stage 5 / final-cutover tests). Each test starts from its own Postgres copy of the snapshot it
// needs, instead of re-applying 116–120 migrations on every case.
let beforeRegistry: TestDatabase;
let atFinalCutover: TestDatabase;
let snapshotHome: Awaited<ReturnType<typeof seedPrivatePublisher>>;
let stage4Fixture: FinalCutoverFixture;
let activeClone: TestDatabase | undefined;
let activeDatabase: Kysely<DatabaseSchema> | undefined;
let database: Kysely<DatabaseSchema>;
let home: Awaited<ReturnType<typeof seedPrivatePublisher>>;

async function useSnapshot(snapshot: TestDatabase): Promise<void> {
  if (activeClone) throw new Error("Snapshot already active for this test");
  const clone = await cloneTestDatabase("host", { fromSnapshotOf: snapshot });
  activeClone = clone;
  database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  activeDatabase = database;
  home = snapshotHome;
}

const useBeforeRegistry = () => useSnapshot(beforeRegistry);

beforeAll(async () => {
  beforeRegistry = await cloneTestDatabase("host");
  const preRegistryPool = templateDatabasePool(beforeRegistry.url);
  database = ofNoCompany(
    createDatabase({ connectionString: beforeRegistry.url }, preRegistryPool.pool),
  );
  try {
    await sql.raw(emptyPublicSchema()).execute(database);
    await migrateToLatest(database, {
      async getMigrations() {
        return Object.fromEntries(
          Object.entries(await migrationProvider().getMigrations()).filter(
            ([name]) => name < pluginRegistryMigrationName,
          ),
        );
      },
    });
    snapshotHome = await seedPrivatePublisher(database);
    home = snapshotHome;
  } finally {
    await preRegistryPool.close(() => database.destroy());
  }

  atFinalCutover = await cloneTestDatabase("host", { fromSnapshotOf: beforeRegistry });
  const stage4Pool = templateDatabasePool(atFinalCutover.url);
  database = ofNoCompany(createDatabase({ connectionString: atFinalCutover.url }, stage4Pool.pool));
  home = snapshotHome;
  try {
    stage4Fixture = await seedFinalCutoverFixture();
  } finally {
    await stage4Pool.close(() => database.destroy());
  }
});

afterAll(async () => {
  await atFinalCutover?.drop();
  await beforeRegistry?.drop();
});

afterEach(async () => {
  const db = activeDatabase;
  const clone = activeClone;
  activeDatabase = undefined;
  activeClone = undefined;
  try {
    await db?.destroy();
  } finally {
    await clone?.drop();
  }
});

function migrateStage4() {
  return migrateToLatest(database, {
    async getMigrations() {
      return Object.fromEntries(
        Object.entries(await migrationProvider().getMigrations()).filter(
          ([name]) => name <= pluginHostedVersionsMigrationName,
        ),
      );
    },
  });
}

function registryVersions(pluginId: string) {
  return historicalPluginSchema(database)
    .selectFrom("pluginRegistryVersions")
    .selectAll()
    .where("pluginId", "=", pluginId)
    .orderBy("version", "desc")
    .execute();
}

function historicalPlugin(id: string) {
  return historicalPluginSchema(database)
    .selectFrom("pluginRegistryPlugins")
    .selectAll()
    .where("id", "=", id)
    .where("ownerId", "=", home.userId)
    .where("deleting", "=", false)
    .executeTakeFirst();
}

async function migratedServerId(transportId: string) {
  const row = await database
    .selectFrom("plugins")
    .innerJoin("pluginVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "plugins.id")
        .onRef("version.version", "=", "plugins.activeVersion"),
    )
    .select("plugins.id")
    .where(sql<boolean>`version.server->>'transportId' = ${transportId}`)
    .executeTakeFirstOrThrow();
  return row.id;
}

it("upgrades malformed legacy server grant entries without inventing a target", async () => {
  await useBeforeRegistry();
  const connections = new AgentConnectionStore(database);
  const ids = [];
  for (const resources of [
    { unexpected: true },
    [{ kind: "plugin", access: "read", target: { kind: "local-server", serverId: null } }],
  ]) {
    const connection = await withAgentAccessNotices(database, () =>
      connections.create({
        userId: home.userId,
        label: "Legacy malformed grant",
        clientName: "Legacy client",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant: { scope: "everything" },
      }),
    );
    const grant = { scope: "selected", tasks: false, resources };
    await sql`update agent_connections set "grant" = ${JSON.stringify(grant)}::jsonb where id = ${connection.id}`.execute(
      database,
    );
    ids.push({ id: connection.id, grant });
  }
  await migrateStage4();
  for (const { id, grant } of ids) {
    const row = await database
      .selectFrom("agentConnections")
      .select("grant")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.grant).toEqual(grant);
  }
  expect(
    await historicalPluginSchema(database)
      .selectFrom("pluginRegistryIds")
      .selectAll()
      .where("kind", "=", "local-server")
      .execute(),
  ).toEqual([]);
});

async function legacyApp(
  id: ReturnType<typeof appId>,
  latestVersion: number,
  activeVersion?: number,
) {
  await historicalPluginSchema(database)
    .insertInto("apps")
    .values({
      id,
      ownerId: home.userId,
      threadId: home.threadId,
      runId: home.runId,
      computerId: home.runnerId,
      name: "Duplicate app name",
      creationKey: `create:${id}`,
      latestVersion,
      activeVersion: activeVersion ?? null,
      activeVersionBase: activeVersion ? latestVersion : null,
      createdAt: publishedAt,
      updatedAt: publishedAt,
    })
    .execute();
}

async function engineSchema() {
  // These are the persistent catalogue tables the published SDK uses. Version and
  // code IDs belong to the engine, while the registry uses integers per plugin.
  await sql`
    create schema plugin_engine;
    create table plugin_engine.plugin_engine_deployments (
      id varchar(255) primary key, code varchar(255) not null, owner varchar(255) not null,
      build varchar(255) not null, requirements jsonb not null default '{}',
      source_commit varchar(40), file_count integer not null default 1,
      created_at timestamp not null, unique(id, code)
    );
    create table plugin_engine.plugin_engine_apps (
      id varchar(255) primary key, owner varchar(255) not null, code varchar(255) not null,
      slug varchar(63) not null, name varchar(255) not null, active_deployment varchar(255),
      repository varchar(255), copied_from jsonb, deploy_sequence int not null default 0,
      activated_sequence int not null default 0, created_at timestamp not null,
      unique(owner, name), unique(owner, slug)
    );
    create table plugin_engine.opensteer_resource_creations (
      owner text not null, key text not null, kind text not null, result jsonb not null,
      primary key(owner, key, kind)
    );
  `.execute(database);
}

async function legacyPackage(name: string) {
  const id = createIntegrationId("installation");
  const currentVersionId = randomUUID();
  const archivedVersionId = randomUUID();
  const manifest = { name, version: "2.0", skills: [{ name: "notes", digest: sha }] };
  await historicalPluginSchema(database)
    .insertInto("plugins")
    .values({
      id,
      name,
      installedBy: home.userId,
      scope: "deployment",
      currentVersionId: null,
      source: { directory: `packages/${name}` },
      setupThreadId: home.threadId,
      createdAt: archivedAt,
      updatedAt: publishedAt,
    })
    .execute();
  await historicalPluginSchema(database)
    .insertInto("pluginVersions")
    .values([
      {
        id: currentVersionId,
        pluginId: id,
        digest: sha,
        packageFormat: "opensteer.plugin-package/2",
        manifest: jsonValue(manifest),
        createdAt: publishedAt,
      },
      {
        id: archivedVersionId,
        pluginId: id,
        digest: otherSha,
        packageFormat: null,
        manifest: jsonValue({ ...manifest, version: "1.0" }),
        createdAt: archivedAt,
      },
    ])
    .execute();
  await historicalPluginSchema(database)
    .updateTable("plugins")
    .set({ currentVersionId })
    .where("id", "=", id)
    .execute();
  return { id, currentVersionId, archivedVersionId, manifest };
}

async function legacyInstallation(packageId: string | null) {
  const id = createIntegrationId("installation");
  await database
    .withTables<import("./schema.js").PrePluginTables>()
    .insertInto("integrationInstallations")
    .values({
      id,
      pluginId: packageId,
      name: id,
      title: "Machine tools",
      description: "MCP tools",
      version: null,
      sourceKind: "plugin",
      trust: "administrator-approved",
      manifest: {},
      provenance: { snapshotDigest: sha },
      status: "active",
      revision: 1,
      createdBy: home.userId,
      updatedBy: home.userId,
      createdAt: publishedAt,
      updatedAt: publishedAt,
    })
    .execute();
  return id;
}

async function legacyServer(
  installationId: Awaited<ReturnType<typeof legacyInstallation>>,
  packageId: string | undefined,
  state: "approved" | "waiting" | "stale",
) {
  const id = createIntegrationId("server");
  const launch =
    state === "approved"
      ? {
          type: "stdio",
          command: "node",
          args: ["serve.mjs"],
          cwd: "${PLUGIN_ROOT}",
          env: { PLUGIN_DATA: "${PLUGIN_DATA}", UNICODE: "é", "𐀀": "astral", "\uE000": "bmp" },
          secrets: [{ name: "TOKEN", title: "Token" }],
          ...(packageId ? { pluginId: packageId, packageDigest: sha } : {}),
        }
      : {
          type: "streamable-http",
          url: "http://127.0.0.1:4100/mcp",
          headers: {},
          ...(packageId ? { pluginId: packageId, packageDigest: sha } : {}),
        };
  await historicalPluginSchema(database)
    .withTables<import("./schema.js").PrePluginTables>()
    .insertInto("integrationServers")
    .values({
      id,
      installationId,
      name: state,
      connectionRequirement: { kind: "none" },
      transport: jsonValue({ type: "runner", launch, runnerId: home.runnerId }),
      status: "needs-attention",
      statusDetail: state,
      toolGeneration: 4,
      approvedLaunchDigest:
        state === "approved"
          ? localMcpLaunchDigest(launch)
          : state === "stale"
            ? "previous-launch"
            : null,
      createdAt: publishedAt,
      updatedAt: publishedAt,
    })
    .execute();
  return { id, launch };
}

it("preserves app, engine and runner estates and their backend identities across two starts", async () => {
  await useBeforeRegistry();
  const html = appId();
  const bundle = appId();
  const server = appId();
  const reserved = appId();
  const engine = appId();
  const spec = {
    folder: { computerId: home.runnerId, path: "/tmp/private-publisher/server" },
    command: "node serve.mjs",
  };
  const assets = {
    "index.html": { sha256: sha, sizeBytes: 20, contentType: "text/html" },
  } satisfies AppBundleManifest;

  await legacyApp(html, 3, 1);
  await legacyApp(bundle, 1);
  await legacyApp(server, 1);
  await legacyApp(reserved, 0);
  await sql`insert into app_versions
    (app_id, version, sha256, size_bytes, bundle, server, api_access, created_by_run, publish_key, pruned_at, created_at)
    values
    (${html}, 1, ${sha}, 20, null, null, 'read', ${home.runId}, 'html-one', null, ${archivedAt}),
    (${html}, 2, null, null, null, null, null, ${home.runId}, 'html-two', ${publishedAt}, ${archivedAt}),
    (${html}, 3, ${otherSha}, 40, null, null, null, ${home.runId}, 'html-three', null, ${publishedAt}),
    (${bundle}, 1, null, 20, ${jsonValue(assets)}::jsonb, null, null, ${home.runId}, 'bundle', null, ${publishedAt}),
    (${server}, 1, null, null, null, ${jsonValue(spec)}::jsonb, null, ${home.runId}, 'server', null, ${publishedAt})
  `.execute(database);
  await sql`insert into app_servers (app_id, computer_id, port, desired_state, generation, last_error)
    values (${server}, ${home.runnerId}, 50000, 'stopped', 3, 'Stopped by the owner'),
           (${reserved}, ${home.runnerId}, 50001, 'stopped', 1, null)`.execute(database);
  await sql`insert into app_kv (app_id, key, value, size_bytes)
    values (${html}, 'counter', '{"value":2}', 11)`.execute(database);
  const deploymentId = `had_${randomUUID()}`;
  const staticDeploymentId = `had_${randomUUID()}`;
  const archivedDeploymentId = `had_${randomUUID()}`;
  const hostedLink = "https://visitor.example.invalid/share/retained";
  // A live server app mid-redeploy, a static app being unshared while its upload is cancelled, and
  // an archived static app: every hosted kind and lifecycle state the standalone service records.
  await sql`insert into app_hosted_deployments
    (app_id, deployment_id, kind, status, url, persistent_data, env_keys, live_version, deployed_at,
     operation_stage, operation_version, operation_started_at, operation_cancelling, failure_stage,
     failure_version, failure_message, failed_at, unshared_at, cleanup_at, archived_at)
    values (${server}, ${deploymentId}, 'server', 'live', 'https://retained.example.invalid', true, '["KEY"]', 1,
      ${archivedAt}, 'building', 1, ${publishedAt}, false, 'starting', 1, 'Exited', ${archivedAt}, null, null, null),
      (${html}, ${staticDeploymentId}, 'static', 'unshared', 'https://static.example.invalid', false, '[]', 3,
      ${archivedAt}, 'uploading', 3, ${publishedAt}, true, null, null, null, null, ${publishedAt}, ${publishedAt},
      null),
      (${bundle}, ${archivedDeploymentId}, 'static', 'archived', 'https://archived.example.invalid', false, '[]',
      null, null, null, null, null, false, null, null, null, null, ${archivedAt}, ${archivedAt}, ${publishedAt})
  `.execute(database);
  await sql`insert into app_hosted_cleanup_queue (app_id, created_at) values (${appId()}, ${publishedAt})`.execute(
    database,
  );
  const homeLinkId = randomUUID();
  const hostedLinkId = randomUUID();
  // A link shared from the Home itself was revoked when sharing moved to the hosted service.
  await sql`insert into app_access
    (id, app_id, kind, granted_by, created_at, last_used_at, external_link, revoked_at)
    values (${homeLinkId}, ${html}, 'link', '{"kind":"user-session"}', ${archivedAt}, ${publishedAt}, null,
      ${publishedAt}),
      (${hostedLinkId}, ${server}, 'link', '{"kind":"user-session"}', ${archivedAt}, null, ${hostedLink},
      null)`.execute(database);
  const deviceId = await getSelfDeviceId(database, home.runnerId);
  expect(deviceId).not.toBeNull();
  const openTab = createId("tab");
  const closedTab = createId("tab");
  await sql`insert into personal_tabs (id, owner_id, kind, computer_id, title, app_id, opened_by, generation, closed_at)
    values (${openTab}, ${home.userId}, 'app', ${deviceId}, 'HTML', ${html}, '"person"', 1, null),
      (${closedTab}, ${home.userId}, 'app', ${deviceId}, 'Hosted', ${server}, '"person"', 4, ${publishedAt})`.execute(
    database,
  );
  await sql`insert into transcript_items (id, thread_id, run_id, kind, position, visible, is_turn_start, created_at, app_id, view)
    values ('app:' || ${html}, ${home.threadId}, ${home.runId}, 'app', 11, true, false, ${publishedAt},
      ${html}, '{"title":"Retained card","version":1}')`.execute(database);

  await engineSchema();
  await sql`insert into plugin_engine.plugin_engine_deployments (id, code, owner, build, source_commit, created_at)
    values ('dpl_second', 'code_owner', 'personal', 'build2', ${sha.slice(0, 40)}, ${publishedAt}),
           ('dpl_first', 'code_owner', 'personal', 'build1', null, ${archivedAt}),
           ('dpl_foreign', 'code_owner', 'other', 'foreign_build', null, ${archivedAt})`.execute(
    database,
  );
  await sql`insert into plugin_engine.plugin_engine_apps (id, owner, code, slug, name, active_deployment, created_at)
    values (${engine}, 'personal', 'code_owner', 'notes', 'Notes', 'dpl_first', ${archivedAt})`.execute(
    database,
  );
  await sql`insert into plugin_engine.opensteer_resource_creations
    values ('personal', 'engine-key', 'plugin', jsonb_build_object('status','installed','origin','catalog',
      'plugin',jsonb_build_object('id',${engine}::text),'version',jsonb_build_object('id','dpl_first')))`.execute(
    database,
  );
  await sql`insert into plugin_agent_settings (owner_user_id, plugin_id, access, author, version_authors)
    values (${home.userId}, ${engine}, 'all', 'catalog', '{"dpl_first":"catalog","dpl_second":"agent"}')`.execute(
    database,
  );

  const multi = await legacyPackage("package-multi");
  const single = await legacyPackage("package-single");
  const skills = await legacyPackage("skills-only");
  const multiInstallation = await legacyInstallation(multi.id);
  const singleInstallation = await legacyInstallation(single.id);
  const approved = await legacyServer(multiInstallation, multi.id, "approved");
  const waiting = await legacyServer(multiInstallation, multi.id, "waiting");
  const stale = await legacyServer(singleInstallation, single.id, "stale");
  const missing = createIntegrationId("server");
  const tool = createIntegrationId("tool");
  await sql`insert into integration_tools
    (id, server_id, name, title, description, input_schema, annotations, schema_digest, definition_names, status)
    values (${tool}, ${approved.id}, 'read', 'Read', 'Read notes',
      '{"type":"object"}', '{"readOnlyHint":true}', 'retained-digest', array['fixture'], 'active')`.execute(
    database,
  );
  await sql`insert into integration_tool_definitions (server_id, definitions)
    values (${approved.id}, '{"fixture":{"type":"string"}}')`.execute(database);
  const encrypted = Buffer.from("sealed-fixture");
  const reviewId = randomUUID();
  const deployment = await database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();
  await sql`insert into computer_app_setup_requests
    (id, kind, deployment_id, owner_user_id, runner_id, definition_id, definition_digest, access, server, created_at, expires_at)
    values (${reviewId}, 'server', ${deployment.id}, ${home.userId}, ${deviceId},
      ${waiting.id}, ${localMcpLaunchDigest(waiting.launch)}, 'read-write', ${jsonValue({
        installationTitle: "Machine tools",
        launch: waiting.launch,
        name: "waiting",
        serverId: waiting.id,
      })}::jsonb, ${publishedAt}, now() + interval '1 day')`.execute(database);
  await sql`insert into integration_server_secrets (server_id, runner_id, encrypted_payload) values
    (${approved.id}, ${home.runnerId}, ${encrypted})`.execute(database);
  await sql`insert into plugin_owner_settings values
    (${home.userId}, ${JSON.stringify(["plugin", skills.id])},
      ${jsonValue({ kind: "plugin", pluginId: skills.id })}::jsonb, false, 2)`.execute(database);

  const grant = {
    scope: "selected",
    tasks: true,
    resources: [
      { kind: "plugin", access: "read", target: { kind: "local-server", serverId: approved.id } },
      {
        kind: "plugin",
        access: "read-write",
        target: { kind: "local-server", serverId: waiting.id },
      },
      { kind: "plugin", access: "read", target: { kind: "local-server", serverId: missing } },
    ],
  };
  const connectionId = `mcn_${randomUUID()}`;
  await withAgentAccessNotices(database, () =>
    new AgentConnectionStore(database).createToken({
      userId: home.userId,
      connectionId,
      label: "Registry fixture",
      accessMode: "approval-required",
      // The grant this Home really held is written below. Naming its parts here needs later tables.
      grant: { scope: "everything" },
      tokenHash: sha,
    }),
  );
  await database
    .updateTable("agentConnections")
    .set({ grantRevision: 4, grant: sql`${JSON.stringify(grant)}::jsonb` })
    .where("id", "=", connectionId)
    .execute();

  const registryUpgrade = await migrateToLatest(database, {
    async getMigrations() {
      return Object.fromEntries(
        Object.entries(await migrationProvider().getMigrations()).filter(
          ([name]) => name <= pluginRegistryMigrationName,
        ),
      );
    },
  });
  expect(registryUpgrade.results).toEqual([
    { migrationName: pluginRegistryMigrationName, direction: "Up", status: "Success" },
  ]);
  const sessionId = legacySessionId();
  await sql`insert into agent_sessions (id, connection_id, user_id, thread_id, status)
    values (${sessionId}, ${connectionId}, ${home.userId}, ${home.threadId}, 'active')`.execute(
    database,
  );
  const target = {
    grant: {
      kind: "plugin" as const,
      target: { kind: "local-server" as const, serverId: approved.id },
    },
    name: "Read notes",
    device: null,
  };
  const operationId = createId("agentOperation");
  await sql`insert into agent_operations
    (id, session_id, connection_id, user_id, operation_key, tool, argument_digest, target,
     target_generation, grant_revision, mode, effect, state, calls)
    values (${operationId}, ${sessionId}, ${connectionId}, ${home.userId}, 'legacy-tool-call',
      'plugin_call', ${sha}, ${JSON.stringify(target)}::jsonb, '4', 4, 'approval-required',
      'read', 'admitted', 'Read notes')`.execute(database);
  await database
    .updateTable("agentConnections")
    .set({ revokedAt: publishedAt })
    .where("id", "=", connectionId)
    .execute();
  await sql`update plugin_servers set desired_state = 'running'
    from plugin_registry_ids mapping where plugin_servers.plugin_id = mapping.plugin_id
    and mapping.kind = 'local-server' and mapping.legacy_id = ${waiting.id}`.execute(database);
  const result = await migrateStage4();
  expect(result.results).toEqual([
    { migrationName: pluginServerCutoverMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginConnectionsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginHostedVersionsMigrationName, direction: "Up", status: "Success" },
  ]);
  const all = historicalPluginSchema(database)
    .selectFrom("pluginRegistryPlugins")
    .selectAll()
    .orderBy("id");
  const inventory = await all.execute();
  expect(inventory).toHaveLength(9);
  expect(inventory.every((plugin) => plugin.ownerId === home.userId)).toBe(true);
  expect(await historicalPlugin(html)).toMatchObject({
    id: html,
    activeVersion: 1,
    latestVersion: 3,
    activeVersionBase: 3,
    threadId: home.threadId,
    runId: home.runId,
    creationKey: `create:${html}`,
    createdAt: publishedAt,
  });
  expect(await historicalPlugin(reserved)).toMatchObject({
    activeVersion: null,
    latestVersion: 0,
  });
  expect(await registryVersions(html)).toMatchObject([
    { version: 3, pageSource: "pages", pages: { sha256: otherSha, sizeBytes: 40 } },
    { version: 2, publishKey: "html-two", prunedAt: publishedAt, pages: null, pageSource: null },
    { version: 1, pageSource: "pages", pages: { sha256: sha, sizeBytes: 20 } },
  ]);
  expect(await registryVersions(bundle)).toMatchObject([
    { pages: { bundle: assets, sizeBytes: 20 } },
  ]);
  expect(await registryVersions(server)).toMatchObject([
    { pageSource: "server", server: { kind: "http", source: "in-place", spec } },
  ]);
  expect((await registryVersions(html)).find(({ version }) => version === 1)?.pages).toEqual({
    sha256: sha,
    sizeBytes: 20,
  });
  expect(await database.selectFrom("pluginKv").selectAll().execute()).toMatchObject([
    { pluginId: html, key: "counter", value: { value: 2 }, sizeBytes: 11 },
  ]);
  expect(
    await database
      .selectFrom("pluginAccess")
      .selectAll()
      .orderBy("externalLink", (order) => order.nullsFirst())
      .execute(),
  ).toMatchObject([
    {
      id: homeLinkId,
      pluginId: html,
      externalLink: null,
      lastUsedAt: publishedAt,
      revokedAt: publishedAt,
    },
    { id: hostedLinkId, pluginId: server, externalLink: hostedLink, revokedAt: null },
  ]);
  expect(
    await database.selectFrom("pluginHostedDeployments").selectAll().orderBy("url").execute(),
  ).toMatchObject([
    {
      pluginId: bundle,
      deploymentId: archivedDeploymentId,
      kind: "static",
      status: "archived",
      liveVersion: null,
      operationCancelling: false,
      unsharedAt: archivedAt,
      cleanupAt: archivedAt,
      archivedAt: publishedAt,
    },
    {
      pluginId: server,
      deploymentId,
      kind: "server",
      status: "live",
      envKeys: ["KEY"],
      persistentData: true,
      liveVersion: 1,
      operationVersion: 1,
      operationStage: "building",
      operationCancelling: false,
      failureVersion: 1,
      failureMessage: "Exited",
      unsharedAt: null,
      cleanupAt: null,
      archivedAt: null,
      liveSourceDigest: null,
    },
    {
      pluginId: html,
      deploymentId: staticDeploymentId,
      kind: "static",
      status: "unshared",
      liveVersion: 3,
      operationStage: "uploading",
      operationVersion: 3,
      operationCancelling: true,
      unsharedAt: publishedAt,
      cleanupAt: publishedAt,
      archivedAt: null,
    },
  ]);
  expect(await database.selectFrom("pluginHostedCleanupQueue").selectAll().execute()).toHaveLength(
    1,
  );
  expect(
    (
      await sql`select id, app_id, generation, closed_at from personal_tabs order by generation`.execute(
        database,
      )
    ).rows,
  ).toEqual([
    { id: openTab, appId: html, generation: "1", closedAt: null },
    { id: closedTab, appId: server, generation: "4", closedAt: publishedAt },
  ]);
  expect(
    (
      await sql`select id, app_id, position, view from transcript_items where app_id is not null`.execute(
        database,
      )
    ).rows,
  ).toEqual([
    {
      id: `app:${html}`,
      appId: html,
      position: "11",
      view: { title: "Retained card", version: 1 },
    },
  ]);

  expect(await historicalPlugin(engine)).toMatchObject({
    namespace: "notes",
    activeVersion: 1,
    latestVersion: 2,
    source: { kind: "catalog" },
  });
  expect(await registryVersions(engine)).toMatchObject([
    {
      version: 2,
      sandbox: { deploymentId: "dpl_second", sourceRef: "deployments/dpl_second/source.json" },
    },
    {
      version: 1,
      sandbox: { deploymentId: "dpl_first", buildId: "build1" },
      publishKey: "engine-key",
    },
  ]);
  expect(
    await database
      .selectFrom("pluginAgentSettings")
      .select("versionAuthors")
      .where("pluginId", "=", engine)
      .executeTakeFirst(),
  ).toEqual({
    versionAuthors: { dpl_first: "catalog", dpl_second: "agent" },
  });

  const mappings = await historicalPluginSchema(database)
    .selectFrom("pluginRegistryIds")
    .selectAll()
    .execute();
  const canonical = (id: string) => mappings.find((mapping) => mapping.legacyId === id)!.pluginId;
  expect(new Set(mappings.map((mapping) => mapping.pluginId)).size).toBe(mappings.length);
  const approvedPlugin = canonical(approved.id);
  expect(
    await database
      .selectFrom("agentOperations")
      .select("target")
      .where("id", "=", operationId)
      .executeTakeFirstOrThrow(),
  ).toEqual({
    target: {
      ...target,
      grant: { kind: "plugin", target: { kind: "installed", pluginId: approvedPlugin } },
      serverId: approved.id,
    },
  });
  const waitingPlugin = canonical(waiting.id);
  expect(await registryVersions(approvedPlugin)).toMatchObject([
    {
      version: 2,
      packageDigest: sha,
      packageFormat: "opensteer.plugin-package/2",
      packageManifest: multi.manifest,
      server: {
        kind: "stdio",
        launch: approved.launch,
        dataKey: multi.id,
        snapshotDigest: sha,
        computerId: home.runnerId,
      },
    },
    { version: 1, packageDigest: otherSha, packageFormat: null, server: null },
  ]);
  expect(await registryVersions(waitingPlugin)).toMatchObject([
    {
      version: 2,
      packageDigest: sha,
      server: { kind: "attach", launch: waiting.launch, dataKey: multi.id },
    },
    { version: 1, packageDigest: otherSha, server: null },
  ]);
  expect(await registryVersions(canonical(skills.id))).toMatchObject([
    { version: 2, packageManifest: skills.manifest, sandbox: null, pages: null, server: null },
    { version: 1, packageDigest: otherSha, server: null },
  ]);
  expect(
    await historicalPluginSchema(database)
      .selectFrom("pluginRegistryVersionIds")
      .selectAll()
      .where("pluginId", "=", approvedPlugin)
      .orderBy("version")
      .execute(),
  ).toEqual([
    { pluginId: approvedPlugin, legacyVersionId: multi.archivedVersionId, version: 1 },
    { pluginId: approvedPlugin, legacyVersionId: multi.currentVersionId, version: 2 },
  ]);
  const placements = await database.selectFrom("pluginServers").selectAll().execute();
  expect(placements).toHaveLength(5);
  expect(placements).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ pluginId: reserved, version: null, port: 50001 }),
      expect.objectContaining({
        pluginId: server,
        version: 1,
        port: 50000,
        generation: "3",
        desiredState: "stopped",
      }),
      expect.objectContaining({
        pluginId: approvedPlugin,
        version: 2,
        generation: "4",
        desiredState: "running",
        port: null,
      }),
      expect.objectContaining({ pluginId: waitingPlugin, desiredState: "stopped" }),
      expect.objectContaining({ pluginId: canonical(stale.id), desiredState: "stopped" }),
    ]),
  );
  expect(await database.selectFrom("pluginServerSecrets").selectAll().execute()).toMatchObject([
    {
      pluginId: approvedPlugin,
      computerId: home.runnerId,
      sealedRecordId: approved.id,
      encryptedPayload: encrypted,
    },
  ]);
  expect(await database.selectFrom("pluginServerTools").selectAll().execute()).toMatchObject([
    {
      id: tool,
      pluginId: approvedPlugin,
      version: 2,
      generation: "4",
      name: "read",
      definitionNames: ["fixture"],
    },
  ]);
  expect(
    await database.selectFrom("pluginServerToolDefinitions").selectAll().execute(),
  ).toMatchObject([
    {
      pluginId: approvedPlugin,
      version: 2,
      generation: "4",
      definitions: { fixture: { type: "string" } },
    },
  ]);
  expect(
    await database
      .selectFrom("agentConnections")
      .select(["accessMode", "grantRevision", "revokedAt"])
      .where("id", "=", connectionId)
      .executeTakeFirst(),
  ).toEqual({
    accessMode: "approval-required",
    grantRevision: 4,
    revokedAt: publishedAt,
  });
  const canonicalGrant = AgentGrantSchema.parse({
    ...grant,
    resources: [
      { kind: "plugin", access: "read", target: { kind: "installed", pluginId: approvedPlugin } },
      {
        kind: "plugin",
        access: "read-write",
        target: { kind: "installed", pluginId: waitingPlugin },
      },
      {
        kind: "plugin",
        access: "read",
        target: { kind: "installed", pluginId: canonical(missing) },
      },
    ],
  });
  expect(AgentGrantSchema.safeParse(grant).success).toBe(false);
  expect(
    await database
      .selectFrom("agentConnections")
      .select("grant")
      .where("id", "=", connectionId)
      .executeTakeFirst(),
  ).toEqual({ grant: canonicalGrant });
  expect(await historicalPlugin(canonical(missing))).toBeUndefined();
  expect(
    await database
      .withTables<PrePluginTables>()
      .selectFrom("computerAppSetupRequests")
      .select(["withdrawnAt", "withdrawalReason"])
      .where("id", "=", reviewId)
      .executeTakeFirst(),
  ).toMatchObject({
    withdrawnAt: expect.any(Date),
    withdrawalReason: expect.stringContaining("retired"),
  });
  expect(
    (
      await historicalPluginSchema(database)
        .selectFrom("pluginRegistryActivePackages as package")
        .select("package.id")
        .where("package.id", "!=", skills.id)
        .execute()
    )
      .map(({ id }) => id)
      .sort(),
  ).toEqual([multi.id, single.id].sort());

  expect((await migrateStage4()).results).toEqual([]);
  expect(await all.execute()).toEqual(inventory);
  await sql`update plugin_engine.plugin_engine_apps set active_deployment = 'dpl_second' where id = ${engine}`.execute(
    database,
  );
  expect(await historicalPlugin(engine)).toMatchObject({
    activeVersion: 2,
    latestVersion: 2,
  });
  await historicalPluginSchema(database)
    .updateTable("apps")
    .set({ name: "Renamed" })
    .where("id", "=", html)
    .execute();
  expect(await historicalPlugin(html)).toMatchObject({ name: "Renamed" });

  // A discovery publishes its tool rows and generation in the same legacy transaction.
  await database.transaction().execute(async (tx) => {
    await tx
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationServers")
      .select("id")
      .where("id", "=", approved.id)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await historicalPluginSchema(tx)
      .selectFrom("pluginRegistryPlugins")
      .select("id")
      .where("id", "=", approvedPlugin)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await tx
      .selectFrom("pluginServers")
      .select("pluginId")
      .where("pluginId", "=", approvedPlugin)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await tx
      .withTables<import("./schema.js").PrePluginTables>()
      .updateTable("integrationTools")
      .set({ description: "Updated notes" })
      .where("id", "=", tool)
      .execute();
    await tx
      .withTables<import("./schema.js").PrePluginTables>()
      .updateTable("integrationServers")
      .set({ toolGeneration: 5 })
      .where("id", "=", approved.id)
      .execute();
    await sql`set constraints mirror_registry_local_source immediate`.execute(tx);
  });
  expect(await database.selectFrom("pluginServerTools").selectAll().execute()).toMatchObject([
    {
      id: tool,
      pluginId: approvedPlugin,
      version: 2,
      generation: "5",
      description: "Updated notes",
    },
  ]);
  expect(
    await database.selectFrom("pluginServerToolDefinitions").selectAll().execute(),
  ).toMatchObject([
    {
      pluginId: approvedPlugin,
      version: 2,
      generation: "5",
      definitions: { fixture: { type: "string" } },
    },
  ]);

  const before = (
    await sql`select xmin::text as revision from plugin_registry_plugins where id = ${approvedPlugin}`.execute(
      database,
    )
  ).rows;
  await sql`select registry_local_package(${multi.id})`.execute(database);
  expect(
    (
      await sql`select xmin::text as revision from plugin_registry_plugins where id = ${approvedPlugin}`.execute(
        database,
      )
    ).rows,
  ).toEqual(before);
  await database
    .withTables<import("./schema.js").PrePluginTables>()
    .deleteFrom("integrationServers")
    .where("id", "=", waiting.id)
    .execute();
  expect(await historicalPlugin(waitingPlugin)).toBeUndefined();
  expect(await historicalPlugin(approvedPlugin)).toBeDefined();
  expect(
    await historicalPluginSchema(database)
      .selectFrom("pluginRegistryIds")
      .select("pluginId")
      .where("legacyId", "=", waiting.id)
      .executeTakeFirst(),
  ).toEqual({ pluginId: waitingPlugin });
  const deletedServerGrant = {
    scope: "selected",
    tasks: false,
    resources: [
      { kind: "plugin", access: "read", target: { kind: "local-server", serverId: waiting.id } },
    ],
  };
  expect(
    (
      await sql<{
        grant: unknown;
      }>`select registry_canonical_grant(${JSON.stringify(deletedServerGrant)}::jsonb) as "grant"`.execute(
        database,
      )
    ).rows,
  ).toEqual([
    {
      grant: {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            access: "read",
            target: { kind: "installed", pluginId: waitingPlugin },
          },
        ],
      },
    },
  ]);
});

it("preserves direct servers through cutover, stop, rename and device removal", async () => {
  await useBeforeRegistry();
  const installationId = await legacyInstallation(null);
  const server = await legacyServer(installationId, undefined, "approved");
  await migrateToLatest(database);
  const plugins = new PluginStore(database);
  const servers = new PluginServerStore(database);
  const pluginId = await migratedServerId(server.id);
  const ownerId = home.userId;
  const current = (await servers.get(ownerId, pluginId))!;
  expect(current).toMatchObject({
    desiredState: "running",
    descriptor: { kind: "launch", transportId: server.id },
  });
  expect(await servers.finishStart(pluginId, current.generation, { tools: [] })).toBe(true);
  expect(await plugins.get(ownerId, pluginId)).toMatchObject({ name: "Machine tools" });
  const stopped = await servers.setDesiredState({
    ownerId,
    pluginId,
    desiredState: "stopped",
    expectedGeneration: current.generation,
  });
  const secrets = {
    ownerId,
    pluginId,
    computerId: home.runnerId,
    transportId: server.id,
    generation: stopped.generation,
  };
  await expect(
    servers.writeSecrets({
      ...secrets,
      ownerId: createId("user"),
      update: async () => Buffer.from("wrong"),
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  await expect(
    servers.writeSecrets({
      ...secrets,
      generation: current.generation,
      update: async () => Buffer.from("old"),
    }),
  ).rejects.toMatchObject({ code: "conflict" });
  await servers.writeSecrets({ ...secrets, update: async () => Buffer.from("ciphertext") });
  expect(await servers.readSecrets(ownerId, pluginId, home.runnerId, server.id)).toEqual(
    Buffer.from("ciphertext"),
  );
  await servers.writeSecrets({ ...secrets, update: async () => null });
  expect(await servers.readSecrets(ownerId, pluginId, home.runnerId, server.id)).toBeNull();
  await plugins.rename(ownerId, pluginId, "Renamed");
  expect(await plugins.get(ownerId, pluginId)).toMatchObject({ name: "Renamed" });
  await servers.setDesiredState({
    ownerId,
    pluginId,
    desiredState: "running",
    expectedGeneration: stopped.generation,
  });
  const deviceId = (await getSelfDeviceId(database, home.runnerId))!;
  await database
    .updateTable("devices")
    .set({ removedAt: publishedAt })
    .where("id", "=", deviceId)
    .execute();
  expect(await servers.get(ownerId, pluginId)).toMatchObject({
    desiredState: "stopped",
    retired: true,
  });
  await database
    .updateTable("devices")
    .set({ removedAt: null })
    .where("id", "=", deviceId)
    .execute();
  expect(await servers.get(ownerId, pluginId)).toMatchObject({
    desiredState: "stopped",
    retired: true,
  });
});

it("moves a retained server and retires several placements in registry key order", async () => {
  await useBeforeRegistry();
  const source = await legacyPackage("movable");
  const first = await legacyServer(await legacyInstallation(source.id), source.id, "approved");
  const second = await legacyServer(await legacyInstallation(null), undefined, "approved");
  const third = await legacyServer(await legacyInstallation(null), undefined, "approved");
  const staging = await legacyServer(await legacyInstallation(null), undefined, "approved");
  await migrateStage4();
  const pages = { sha256: otherSha, sizeBytes: 12 };
  await historicalPluginSchema(database)
    .updateTable("pluginVersions")
    .set({ pages: jsonValue(pages) })
    .where("id", "=", source.currentVersionId)
    .execute();
  await sql`update plugin_registry_versions version
    set pages = ${jsonValue(pages)}::jsonb, page_source = 'pages'
    from plugin_registry_version_ids mapping
    where (version.plugin_id, version.version) = (mapping.plugin_id, mapping.version)
      and mapping.legacy_version_id = ${source.currentVersionId}`.execute(database);
  await migrateToLatest(database);
  const plugins = new PluginStore(database);
  const servers = new PluginServerStore(database);
  const runnerId = createId("runner");
  await database
    .updateTable("personalRemoteAccess")
    .set({ generation: 1, mode: "private", routeOrigin: "https://server-migration.test" })
    .execute();
  await enrollTestRunner(new OpensteerStore(database), {
    allowedModules: personalComputerGrant,
    createdBy: home.userId,
    environmentId: createId("environment"),
    name: "Remote server",
    runnerId,
    runnerKind: "local",
    tokenSuffix: runnerId,
  });
  const firstId = await migratedServerId(first.id);
  const ownerId = home.userId;
  const firstRecord = (await plugins.get(ownerId, firstId))!;
  const base = firstRecord.activeVersion!;
  const descriptor = firstRecord.version!.server!;
  expect(firstRecord.version?.pages).toEqual(pages);
  const move = async (pluginId: string) => {
    const current = (await servers.get(ownerId, pluginId))!;
    const placement = await servers.stage({
      ownerId,
      pluginId,
      computerId: runnerId,
      version: current.version!,
      descriptor: current.descriptor!,
    });
    await commitPersonalMutation(database, (tx) =>
      servers.commitPlacement(tx, {
        ownerId,
        pluginId,
        version: current.version!,
        stagedServer: { computerId: runnerId, generation: placement.generation, tools: [] },
      }),
    );
    expect(await servers.get(ownerId, pluginId)).toMatchObject({
      computerId: runnerId,
      desiredState: "running",
    });
  };
  await move(firstId);
  expect(await plugins.get(ownerId, firstId)).toMatchObject({
    activeVersion: base,
    version: { server: descriptor, pages },
  });
  expect(await servers.readSecrets(ownerId, firstId, runnerId, first.id)).toBeNull();
  const connectionId = `mcn_${randomUUID()}`;
  await new AgentConnectionStore(database).createToken({
    userId: home.userId,
    connectionId,
    tokenHash: sha,
    label: "Device tools",
    accessMode: "full-access",
    grant: {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device", deviceId: (await getSelfDeviceId(database, runnerId))! }],
    },
  });
  const execution = await admitExecution(database, {
    ownerUserId: home.userId,
    subject: { kind: "connection", agentConnectionId: connectionId },
  });
  const receipt = {
    grant: { kind: "plugin" as const, target: { kind: "installed" as const, pluginId: firstId } },
    serverId: firstId,
    name: "Retained MCP tool",
    device: null,
  };
  expect(authorizeTarget(execution, receipt.grant)).toBeNull();
  expect(authorizeTarget(execution, agentOperationGrantTarget(receipt))).toBe("read-write");
  const otherIds = await Promise.all([second, third].map(({ id }) => migratedServerId(id)));
  for (const pluginId of otherIds) await move(pluginId);
  const stagingId = await migratedServerId(staging.id);
  const unchanged = (await servers.get(ownerId, stagingId))!;
  const staged = await servers.stage({
    ownerId,
    pluginId: stagingId,
    computerId: runnerId,
    version: unchanged.version!,
    descriptor: unchanged.descriptor!,
  });
  await new OpensteerStore(database).revokeRunner(runnerId, ownerId);
  for (const pluginId of [firstId, ...otherIds])
    expect(await servers.get(ownerId, pluginId)).toMatchObject({
      desiredState: "stopped",
      retired: true,
    });
  expect(await servers.get(ownerId, stagingId)).toMatchObject({
    computerId: home.runnerId,
    generation: unchanged.generation,
    desiredState: "running",
    retired: false,
    staged: { computerId: runnerId, generation: staged.generation, fenced: true },
  });
  await expect(
    commitPersonalMutation(database, (tx) =>
      servers.commitPlacement(tx, {
        ownerId,
        pluginId: stagingId,
        version: unchanged.version!,
        stagedServer: { computerId: runnerId, generation: staged.generation, tools: [] },
      }),
    ),
  ).rejects.toMatchObject({ code: "conflict" });
  expect(await plugins.get(ownerId, firstId)).toMatchObject({
    activeVersion: base,
    version: { server: descriptor, pages },
  });
});

it("records the origin once for both pages and server publications", async () => {
  await useBeforeRegistry();
  await migrateToLatest(database);
  const originConnectionId = `mcn_${randomUUID()}`;
  await new AgentConnectionStore(database).createToken({
    userId: home.userId,
    connectionId: originConnectionId,
    tokenHash: sha,
    label: "Publisher",
    accessMode: "full-access",
    grant: { scope: "everything" },
  });
  const plugins = new PluginStore(database);
  const person = { ownerId: home.userId };
  const agent = { ...person, originConnectionId };
  const html = { pageSource: "pages", pages: { sha256: sha, sizeBytes: 10 } } as const;
  const pages = await publishTestPlugin(database, {
    ...agent,
    ...html,
    name: "Pages",
    publishKey: "pages",
  });
  expect(await plugins.get(home.userId, pages.pluginId)).toMatchObject({ originConnectionId });
  await publishTestPlugin(database, {
    ...person,
    ...html,
    pluginId: pages.pluginId,
    name: "Edited",
    publishKey: "edited",
  });
  expect(await plugins.get(home.userId, pages.pluginId)).toMatchObject({ originConnectionId });
  const server = {
    pageSource: "server",
    computerId: home.runnerId,
    server: { kind: "start", spec: { folder: home.agentHome, command: "serve" } },
  } as const;
  const managed = await publishTestPlugin(database, {
    ...person,
    ...server,
    name: "Managed server",
    publishKey: "managed",
  });
  await publishTestPlugin(database, {
    ...agent,
    ...server,
    pluginId: managed.pluginId,
    name: "Replaced",
    publishKey: "replaced",
  });
  expect(await plugins.get(home.userId, managed.pluginId)).toMatchObject({
    originConnectionId: null,
  });
});

it("boots with a published app whose active version is absent, projected without one", async () => {
  await useBeforeRegistry();
  const id = appId();
  await legacyApp(id, 1);
  expect((await migrateStage4()).results).toEqual([
    { migrationName: pluginRegistryMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginServerCutoverMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginConnectionsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginHostedVersionsMigrationName, direction: "Up", status: "Success" },
  ]);
  expect(await historicalPlugin(id)).toMatchObject({
    id,
    latestVersion: 1,
    activeVersion: null,
  });
  expect(await historicalPluginSchema(database).selectFrom("apps").select("id").execute()).toEqual([
    { id },
  ]);
});

it("migrates only approved active app pages to person-owned Supervised connections", async () => {
  await useBeforeRegistry();
  const read = appId();
  const readWrite = appId();
  const unapproved = appId();
  const malformed = appId();
  const missing = appId();
  for (const id of [read, readWrite, unapproved, malformed, missing])
    await legacyApp(id, 2, id === read ? undefined : 2);
  await sql`insert into app_versions
    (app_id, version, sha256, size_bytes, api_access, publish_key, created_at)
    values
      (${read}, 1, ${sha}, 20, 'read-write', 'read-old', ${archivedAt}),
      (${read}, 2, ${sha}, 20, 'read', 'read-current', ${publishedAt}),
      (${readWrite}, 1, ${sha}, 20, null, 'write-old', ${archivedAt}),
      (${readWrite}, 2, ${sha}, 20, 'read-write', 'write-current', ${publishedAt}),
      (${unapproved}, 1, ${sha}, 20, 'read', 'unapproved-old', ${archivedAt}),
      (${unapproved}, 2, ${sha}, 20, null, 'unapproved-current', ${publishedAt}),
      (${malformed}, 2, null, null, 'read-write', 'malformed-current', ${publishedAt})`.execute(
    database,
  );
  await sql`insert into ui_surfaces (owner_id, slot, app_id) values
      (${home.userId}, 'home', ${read}), (${home.userId}, 'sidebar', ${readWrite})`.execute(
    database,
  );

  await migrateStage4();
  expect(
    (
      await sql<{
        exists: boolean;
      }>`select to_regclass('ui_surfaces') is not null as exists`.execute(database)
    ).rows,
  ).toEqual([{ exists: false }]);
  const rows = await database
    .selectFrom("agentConnections")
    .select([
      "pluginId",
      "pluginVersion",
      "principalKind",
      "parentConnectionId",
      "credential",
      "grant",
      "accessMode",
      "revokedAt",
    ])
    .where("userId", "=", home.userId)
    .where("principalKind", "=", "plugin")
    .execute();
  expect(rows).toHaveLength(2);
  expect(rows).toEqual(
    expect.arrayContaining(
      [read, readWrite].map((pluginId) => ({
        pluginId,
        pluginVersion: 2,
        principalKind: "plugin",
        parentConnectionId: null,
        credential: null,
        grant: { scope: "everything" },
        accessMode: "approval-required",
        revokedAt: null,
      })),
    ),
  );
});

it("boots with an active engine version owned by a different principal, projected inactive", async () => {
  await useBeforeRegistry();
  const id = appId();
  await engineSchema();
  await sql`insert into plugin_engine.plugin_engine_deployments (id, code, owner, build, created_at)
    values ('foreign_deployment', 'code_owner', 'other', 'build', ${publishedAt})`.execute(
    database,
  );
  await sql`insert into plugin_engine.plugin_engine_apps (id, owner, code, slug, name, active_deployment, created_at)
    values (${id}, 'personal', 'code_owner', 'notes', 'Notes', 'foreign_deployment', ${archivedAt})`.execute(
    database,
  );
  expect((await migrateStage4()).results).toEqual([
    { migrationName: pluginRegistryMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginServerCutoverMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginConnectionsMigrationName, direction: "Up", status: "Success" },
    { migrationName: pluginHostedVersionsMigrationName, direction: "Up", status: "Success" },
  ]);
  expect(await historicalPlugin(id)).toMatchObject({
    id,
    latestVersion: 0,
    activeVersion: null,
  });
  expect(
    await historicalPluginSchema(database)
      .selectFrom("pluginRegistryVersions")
      .selectAll()
      .execute(),
  ).toEqual([]);
  expect(
    (
      await sql`select id, active_deployment from plugin_engine.plugin_engine_apps`.execute(
        database,
      )
    ).rows,
  ).toEqual([{ id, activeDeployment: "foreign_deployment" }]);
});

async function publishedLegacyApp() {
  const id = appId();
  await legacyApp(id, 1);
  await historicalPluginSchema(database)
    .insertInto("appVersions")
    .values({
      appId: id,
      version: 1,
      sha256: sha,
      sizeBytes: 4,
      bundle: null,
      server: null,
      createdByRun: home.runId,
      publishKey: `publish:${id}`,
      prunedAt: null,
      createdAt: publishedAt,
    })
    .execute();
  return id;
}

it("cuts over a staged Home, carrying tab membership, transcript references and newer KV", async () => {
  await useBeforeRegistry();
  const id = await publishedLegacyApp();
  await historicalPluginSchema(database)
    .insertInto("appKv")
    .values({ appId: id, key: "saved", value: 1, sizeBytes: 1, updatedAt: archivedAt })
    .execute();
  await sql`insert into personal_tabs (id, owner_id, kind, computer_id, title, app_id, opened_by)
    values (${createId("tab")}, ${home.userId}, 'app', ${home.runnerId}, 'Page', ${id}, '{"kind":"person"}')`.execute(
    database,
  );
  await sql`insert into transcript_items (id, thread_id, kind, app_id, position, visible, is_turn_start, view, created_at)
    values (${`app:${id}`}, ${home.threadId}, 'app', ${id}, 1, true, false, '{"title":"Page","version":1}', ${publishedAt})`.execute(
    database,
  );
  await migrateStage4();
  await database
    .updateTable("pluginKv")
    .set({ value: 2, updatedAt: publishedAt })
    .where("pluginId", "=", id)
    .where("key", "=", "saved")
    .execute();
  await database
    .insertInto("pluginKv")
    .values({ pluginId: id, key: "newer", value: 3, sizeBytes: 1, updatedAt: publishedAt })
    .execute();
  expect(
    resultsThrough(
      runStartProofMigrationName,
      (await migrateToLatest(database, beforePluginCutover)).results,
    ),
  ).toEqual([
    { migrationName: pluginFinalCutoverMigrationName, direction: "Up", status: "Success" },
    { migrationName: "0190_plugin_access_off_or_all", direction: "Up", status: "Success" },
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
  expect(await database.selectFrom("personalTabs").select(["kind", "pluginId"]).execute()).toEqual([
    { kind: "plugin", pluginId: id },
  ]);
  expect(
    await database
      .selectFrom("transcriptItems")
      .select(["id", "kind", "pluginId"])
      .where("pluginId", "=", id)
      .execute(),
  ).toEqual([{ id: `app:${id}`, kind: "plugin", pluginId: id }]);
  expect(
    await database
      .selectFrom("pluginKv")
      .select(["key", "value"])
      .where("pluginId", "=", id)
      .orderBy("key")
      .execute(),
  ).toEqual([
    { key: "newer", value: 3 },
    { key: "saved", value: 2 },
  ]);
  const {
    rows: [tables],
  } = await sql<{ legacy: string | null; canonical: string }>`
    select to_regclass('public.apps')::text as legacy, to_regclass('public.plugins')::text as canonical
  `.execute(database);
  expect(tables).toEqual({ legacy: null, canonical: "plugins" });
  expect((await migrateToLatest(database, beforePluginCutover)).results).toEqual([]);
});

async function seedFinalCutoverFixture() {
  const id = await publishedLegacyApp();
  const packageRow = await legacyPackage("cutover-package");
  const installationId = await legacyInstallation(packageRow.id);
  const runner = await legacyServer(installationId, packageRow.id, "approved");
  const toolId = createIntegrationId("tool");
  const encrypted = Buffer.from("stage-five-secret");
  await sql`insert into integration_server_secrets (server_id, runner_id, encrypted_payload)
    values (${runner.id}, ${home.runnerId}, ${encrypted})`.execute(database);
  await sql`insert into integration_tools
    (id, server_id, name, title, description, input_schema, annotations, schema_digest, definition_names, status)
    values (${toolId}, ${runner.id}, 'read', 'Read', '', '{"type":"object"}', '{}', 'digest', array['fixture'], 'active')`.execute(
    database,
  );
  await sql`insert into integration_tool_definitions (server_id, definitions)
    values (${runner.id}, '{"fixture":{"type":"string"}}')`.execute(database);
  const appAccessId = randomUUID();
  await sql`insert into app_access (id, app_id, kind, granted_by, created_at)
    values (${appAccessId}, ${id}, 'link', '{"kind":"person"}', ${publishedAt})`.execute(database);
  await sql`insert into app_kv (app_id, key, value, size_bytes, updated_at)
    values (${id}, 'saved', '1', 1, ${publishedAt})`.execute(database);
  await sql`insert into app_servers (app_id, computer_id, port, desired_state, generation)
    values (${id}, ${home.runnerId}, 55001, 'stopped', 1)`.execute(database);
  const engine = appId();
  await engineSchema();
  await sql`insert into plugin_engine.plugin_engine_deployments (id, code, owner, build, created_at)
    values ('stage-five-deployment', 'engine-code', 'personal', 'build', ${publishedAt})`.execute(
    database,
  );
  await sql`insert into plugin_engine.plugin_engine_apps (id, owner, code, slug, name, active_deployment, created_at)
    values (${engine}, 'personal', 'engine-code', 'stage-five', 'Engine fixture', 'stage-five-deployment', ${publishedAt})`.execute(
    database,
  );
  await sql`create table plugin_engine.plugin_engine_schedules (
    app text not null, name text not null, owner text not null, enabled boolean not null, approval_mode text not null
  )`.execute(database);
  await sql`insert into plugin_engine.plugin_engine_schedules values
    (${engine}, 'manual', 'personal', true, 'browser'), (${engine}, 'automatic', 'personal', true, 'automatic'),
    (${engine}, 'paused', 'personal', false, 'browser')`.execute(database);
  await sql`create table plugin_engine.plugin_engine_scheduled_runs (
    id text primary key, app text not null, name text not null, status text not null,
    request_id text, expires_at timestamptz
  )`.execute(database);
  await sql`insert into plugin_engine.plugin_engine_scheduled_runs values
    ('run_pending_cutover', ${engine}, 'manual', 'awaiting-approval', 'apr_legacy', now() + interval '1 day')`.execute(
    database,
  );
  const connection = await withAgentAccessNotices(database, () =>
    new AgentConnectionStore(database).create({
      userId: home.userId,
      label: "Legacy grant",
      clientName: "Legacy client",
      accessMode: "auto",
      resource: "http://localhost/mcp",
      grant: { scope: "everything" },
    }),
  );
  await migrateStage4();
  const { pluginId } = await historicalPluginSchema(database)
    .selectFrom("pluginRegistryIds")
    .select("pluginId")
    .where("kind", "=", "local-server")
    .where("legacyId", "=", runner.id)
    .executeTakeFirstOrThrow();
  return {
    id,
    pluginId,
    runner,
    toolId,
    engine,
    encrypted,
    installationId,
    connectionId: connection.id,
    appAccessId,
  };
}

async function finalCutoverFixture(): Promise<FinalCutoverFixture> {
  await useSnapshot(atFinalCutover);
  return stage4Fixture;
}

it("flattens a Stage 4 composite's Runner version, placement and catalogue onto its sandbox plugin", async () => {
  const {
    pluginId: backing,
    engine,
    runner,
    encrypted,
    toolId,
    connectionId,
  } = await finalCutoverFixture();
  await sql`insert into plugin_server_components
    (plugin_id, owner_id, parent_plugin_id, backend_id, kind)
    values (${backing}, ${home.userId}, ${engine}, ${runner.id}, 'local-server')`.execute(database);
  await sql`update plugin_registry_versions version
    set server_component_id = ${backing}, server_component_version = backing.active_version,
      server_component_tool_names = array['read']
    from plugin_registry_plugins backing where backing.id = ${backing}
      and version.plugin_id = ${engine}`.execute(database);
  const grant = (pluginId: string) => ({
    scope: "selected" as const,
    tasks: false,
    resources: [
      {
        kind: "plugin" as const,
        target: { kind: "installed" as const, pluginId },
        access: "read" as const,
      },
    ],
  });
  // A Stage 4 client could still save a legacy server grant after the earlier upgrade.
  const held = grant(backing);
  await sql`update agent_connections set "grant" = ${JSON.stringify({
    ...held,
    resources: [
      ...held.resources,
      { kind: "plugin", access: "read", target: { kind: "local-server", serverId: runner.id } },
    ],
  })}::jsonb where id = ${connectionId}`.execute(database);
  const sessionId = legacySessionId();
  const operationId = createId("agentOperation");
  const target = {
    grant: { kind: "plugin", target: { kind: "installed", pluginId: backing } },
    name: "Read",
    device: null,
  };
  await sql`insert into agent_sessions (id, connection_id, user_id, thread_id, status)
    values (${sessionId}, ${connectionId}, ${home.userId}, ${home.threadId}, 'active')`.execute(
    database,
  );
  await sql`insert into agent_operations
    (id, session_id, connection_id, user_id, operation_key, tool, argument_digest, target,
     grant_revision, mode, effect, state, calls)
    values (${operationId}, ${sessionId}, ${connectionId}, ${home.userId}, 'composite-read', 'plugin_call',
      ${sha}, ${JSON.stringify(target)}::jsonb, 1, 'auto', 'read', 'admitted', 'Read')`.execute(
    database,
  );
  const requestId = await operationRequestCopy(operationId, connectionId, sessionId, target);
  await migrateToLatest(database);
  const plugins = new PluginStore(database);
  const servers = new PluginServerStore(database);
  expect(await plugins.get(home.userId, backing)).toBeNull();
  expect(
    await database
      .selectFrom("agentConnections")
      .select("grant")
      .where("id", "=", connectionId)
      .executeTakeFirst(),
  ).toEqual({ grant: grant(engine) });
  const canonicalTarget = {
    ...target,
    grant: { kind: "plugin", target: { kind: "installed", pluginId: engine } },
  };
  expect(
    await database
      .selectFrom("agentOperations")
      .select("target")
      .where("id", "=", operationId)
      .executeTakeFirst(),
  ).toEqual({ target: canonicalTarget });
  expect(
    await database
      .selectFrom("requests")
      .select("agentOperation")
      .where("id", "=", requestId)
      .executeTakeFirst(),
  ).toMatchObject({ agentOperation: { operationId, target: canonicalTarget } });
  expect(await plugins.get(home.userId, engine)).toMatchObject({
    version: {
      sandbox: { deploymentId: "stage-five-deployment" },
      server: { kind: "launch", transportId: runner.id },
    },
  });
  expect(await servers.tools(home.userId, engine)).toMatchObject([{ name: "read" }]);
  expect(await servers.get(home.userId, engine)).toMatchObject({
    computerId: home.runnerId,
    version: 1,
  });
  expect(
    await database
      .selectFrom("pluginServerTools")
      .select(["id", "pluginId", "version"])
      .where("id", "=", toolId)
      .executeTakeFirst(),
  ).toEqual({ id: toolId, pluginId: engine, version: 1 });
  expect(
    await database
      .selectFrom("pluginServerSecrets")
      .select(["pluginId", "sealedRecordId", "encryptedPayload"])
      .where("pluginId", "=", engine)
      .execute(),
  ).toEqual([{ pluginId: engine, sealedRecordId: runner.id, encryptedPayload: encrypted }]);
});

async function operationRequestCopy(
  operationId: string,
  connectionId: string,
  sessionId: string,
  target: unknown,
) {
  const id = createId("request");
  const presentation = {
    kind: "form",
    title: "Allow Runner read?",
    fields: [
      {
        id: "choice",
        prompt: "Allow this once?",
        choices: [
          { label: "Allow once", value: "allow-once" },
          { label: "Don't allow", value: "decline" },
        ],
        custom: false,
        multiSelect: false,
        secret: false,
      },
    ],
  };
  const operationCopy = {
    operationId,
    connectionId,
    summary: "Read",
    calls: "Read",
    agentReason: null,
    target,
    decisionFieldId: "choice",
  };
  await sql`insert into requests
    (id, kind, status, mode, originating_thread_id, originating_agent_session_id, call_id,
     requested_by, required_actor, presentation, payload, agent_operation)
    values (${id}, 'person.question', 'pending', 'durable', ${home.threadId}, ${sessionId}, ${id},
      ${home.userId}, 'requester', ${JSON.stringify(presentation)}::jsonb, '{"kind":"person.question"}',
      ${JSON.stringify(operationCopy)}::jsonb)`.execute(database);
  return id;
}

it.each(["operation", "request copy"] as const)(
  "rejects an unmapped server selector in the %s",
  async (kind) => {
    const { pluginId, connectionId } = await finalCutoverFixture();
    const sessionId = legacySessionId();
    const operationId = createId("agentOperation");
    const target = {
      grant: { kind: "plugin", target: { kind: "installed", pluginId } },
      name: "Read",
      device: null,
    };
    const invalid = { ...target, serverId: createIntegrationId("server") };
    await sql`insert into agent_sessions (id, connection_id, user_id, thread_id, status)
    values (${sessionId}, ${connectionId}, ${home.userId}, ${home.threadId}, 'active')`.execute(
      database,
    );
    await sql`insert into agent_operations
    (id, session_id, connection_id, user_id, operation_key, tool, argument_digest, target,
     grant_revision, mode, effect, state, calls)
    values (${operationId}, ${sessionId}, ${connectionId}, ${home.userId}, 'unmapped-mcp', 'plugin_call',
      ${sha}, ${JSON.stringify(kind === "operation" ? invalid : target)}::jsonb,
      1, 'auto', 'read', 'admitted', 'Read')`.execute(database);
    const requestId = await operationRequestCopy(
      operationId,
      connectionId,
      sessionId,
      kind === "request copy" ? invalid : target,
    );
    await expect(migrateToLatest(database, beforePluginCutover)).rejects.toHaveProperty(
      "cause.message",
      expect.stringContaining("grant or operation names a legacy plugin"),
    );
    const operation = await database
      .selectFrom("agentOperations")
      .select("target")
      .where("id", "=", operationId)
      .executeTakeFirstOrThrow();
    const request = await database
      .selectFrom("requests")
      .select("agentOperation")
      .where("id", "=", requestId)
      .executeTakeFirstOrThrow();
    expect(kind === "operation" ? operation.target : request.agentOperation?.target).toEqual(
      invalid,
    );
  },
);

it("retains Runner secrets and catalogue data, and migrates the schedule enabler ceilings", async () => {
  const { pluginId, runner, encrypted, toolId, engine, connectionId } = await finalCutoverFixture();
  const sessionId = `ags_${randomUUID()}`;
  const operationId = `aop_${randomUUID()}`;
  const attemptId = randomUUID();
  await sql`insert into agent_sessions (id, connection_id, user_id, thread_id, status)
    values (${sessionId}, ${connectionId}, ${home.userId}, ${home.threadId}, 'active')`.execute(
    database,
  );
  const legacyTarget = {
    grant: { kind: "plugin", target: { kind: "local-server", serverId: runner.id } },
    name: "Read",
    device: null,
  };
  await sql`insert into agent_operations
    (id, session_id, connection_id, user_id, operation_key, tool, argument_digest, target,
     grant_revision, mode, effect, state, calls, terminal_evidence_at, completed_at, outcome)
    values (${operationId}, ${sessionId}, ${connectionId}, ${home.userId}, 'legacy-mcp', 'plugin_call', ${sha},
      ${JSON.stringify(legacyTarget)}::jsonb,
      1, 'auto', 'read', 'completed', '{}', ${publishedAt}, ${publishedAt}, 'completed')`.execute(
    database,
  );
  const requestId = await operationRequestCopy(operationId, connectionId, sessionId, {
    ...legacyTarget,
    grant: { kind: "plugin", target: { kind: "installed", pluginId } },
    serverId: runner.id,
  });
  await sql`insert into plugin_server_attempts
    (id, connection_id, admitted_grant_revision, admitted_access_mode, backend, resource_id, generation,
     runner_id, runner_boot_id, runner_connection_id)
    values (${attemptId}, ${connectionId}, 1, 'auto', 'mcp', ${runner.id}, 4, ${home.runnerId}, 'old-boot', 'old-stream')`.execute(
    database,
  );
  await migrateToLatest(database, beforePluginCutover);
  const canonicalTarget = {
    grant: { kind: "plugin", target: { kind: "installed", pluginId } },
    serverId: pluginId,
  };
  expect(
    await database
      .selectFrom("agentOperations")
      .select("target")
      .where("id", "=", operationId as never)
      .executeTakeFirst(),
  ).toMatchObject({ target: canonicalTarget });
  expect(
    await database
      .selectFrom("requests")
      .select("agentOperation")
      .where("id", "=", requestId)
      .executeTakeFirst(),
  ).toMatchObject({ agentOperation: { operationId, target: canonicalTarget } });
  expect(
    await database
      .selectFrom("pluginServerAttempts")
      .selectAll()
      .where("id", "=", attemptId)
      .executeTakeFirst(),
  ).toMatchObject({
    resourceId: pluginId,
    transportResourceId: runner.id,
    terminalEvidenceAt: null,
  });
  expect(
    (
      await sql`select id, status, request_id from plugin_engine.plugin_engine_scheduled_runs`.execute(
        database,
      )
    ).rows,
  ).toEqual([{ id: "run_pending_cutover", status: "awaiting-approval", requestId: "apr_legacy" }]);
  expect(await database.selectFrom("pluginServerSecrets").selectAll().execute()).toMatchObject([
    { pluginId, sealedRecordId: runner.id, encryptedPayload: encrypted },
  ]);
  expect(
    await database.selectFrom("pluginServerTools").select(["id", "pluginId"]).execute(),
  ).toEqual([{ id: toolId, pluginId }]);
  expect(
    await database.selectFrom("pluginServerToolDefinitions").select("definitions").execute(),
  ).toEqual([{ definitions: { fixture: { type: "string" } } }]);
  expect(
    await database
      .selectFrom("pluginScheduleAuthority")
      .select([
        "pluginId",
        "scheduleName",
        "enablerConnectionId",
        "admittedGrantRevision",
        "modeCeiling",
      ])
      .orderBy("scheduleName")
      .execute(),
  ).toEqual([
    {
      pluginId: engine,
      scheduleName: "automatic",
      enablerConnectionId: null,
      admittedGrantRevision: null,
      modeCeiling: "full-access",
    },
    {
      pluginId: engine,
      scheduleName: "manual",
      enablerConnectionId: null,
      admittedGrantRevision: null,
      modeCeiling: "approval-required",
    },
  ]);
});
type FinalCutoverFixture = Awaited<ReturnType<typeof seedFinalCutoverFixture>>;

it("carries active Runner grants to plugin access, keeps Off, and turns Read-only into All (0190_plugin_access_off_or_all)", async () => {
  const { id, installationId, pluginId } = await finalCutoverFixture();
  await sql`insert into integration_grants
    (id, owner_user_id, installation_id, access, alias, is_default, status, created_by, revoked_at)
    values
      (${createIntegrationId("grant")}, ${home.userId}, ${installationId}, 'read', 'Read', true, 'active', ${home.userId}, null),
      (${createIntegrationId("grant")}, ${home.userId}, ${installationId}, 'read-write', 'Old write', false, 'revoked', ${home.userId}, now())`.execute(
    database,
  );
  // Seed the pre-cutover schema directly. Today's store also writes account_access.
  await sql`insert into plugin_agent_settings (owner_user_id, plugin_id, access, author, version_authors)
    values (${home.userId}, ${id}, 'off', 'agent', '{}')
    on conflict (owner_user_id, plugin_id) do update set access = 'off'`.execute(database);
  await migrateToLatest(database, beforePluginCutover);
  expect(
    await database.selectFrom("pluginAgentSettings").select(["pluginId", "decision"]).execute(),
  ).toEqual(
    // 0189_plugin_final_cutover_contract carried the read grant as Read-only;
    // 0190_plugin_access_off_or_all turns Read-only into All, and keeps Off.
    expect.arrayContaining([
      { pluginId, decision: "allow" },
      { pluginId: id, decision: "refuse" },
    ]),
  );
  expect(
    await database
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationGrants")
      .select("id")
      .execute(),
  ).toEqual([]);
  expect(
    await database
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationInstallations")
      .select("id")
      .execute(),
  ).toEqual([]);
});

it("turns a plugin the person set to Read-only into All, and holds Off or All after (0190_plugin_access_off_or_all)", async () => {
  const { id } = await finalCutoverFixture();
  await migrateToLatest(database, {
    async getMigrations() {
      return Object.fromEntries(
        Object.entries(await migrationProvider().getMigrations()).filter(
          ([name]) => name < "0190_plugin_access_off_or_all",
        ),
      );
    },
  });
  await sql`insert into plugin_agent_settings (owner_user_id, plugin_id, access, author)
    values (${home.userId}, ${id}, 'read-only', 'catalog')
    on conflict (owner_user_id, plugin_id) do update set access = 'read-only'`.execute(database);
  expect(
    resultsThrough(
      runStartProofMigrationName,
      (await migrateToLatest(database, beforePluginCutover)).results,
    ),
  ).toEqual([
    { migrationName: "0190_plugin_access_off_or_all", direction: "Up", status: "Success" },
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
  expect(
    await database
      .selectFrom("pluginAgentSettings")
      .select("decision")
      .where("pluginId", "=", id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ decision: "allow" });
  await expect(
    sql`update plugin_agent_settings set decision = 'read-only' where plugin_id = ${id}`.execute(
      database,
    ),
  ).rejects.toThrow(/plugin_agent_settings_decision_check/u);
});

it("removes a rebuildable Runner connection and detaches an independently retained one", async () => {
  const { runner } = await finalCutoverFixture();
  const runtime = createIntegrationId("connection");
  const retained = createIntegrationId("connection");
  await sql`insert into integration_connections
    (id, owner_user_id, connection_kind, provider, connection_method, status, display_name,
     capabilities, integration_server_id, runner_id)
    values
      (${runtime}, ${home.userId}, 'computer', 'mcp', 'computer', 'connected', 'Runner', '[]', ${runner.id}, ${home.runnerId}),
      (${retained}, ${home.userId}, 'computer', 'calendar', 'computer', 'connected', 'Calendar', '[]', ${runner.id}, ${home.runnerId})`.execute(
    database,
  );
  await sql`update integration_connections set computer_access = 'read' where id = ${retained}`.execute(
    database,
  );
  await migrateToLatest(database, beforePluginCutover);
  expect(
    await database
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationConnections")
      .select(["id", "integrationServerId", "computerAccess"])
      .execute(),
  ).toEqual([{ id: retained, integrationServerId: null, computerAccess: "read" }]);
});

it("removes a duplicate Runner account only after proving its secret was carried forward", async () => {
  const { runner, pluginId, encrypted } = await finalCutoverFixture();
  const connection = createIntegrationId("connection");
  const credential = createId("credential");
  await sql`insert into credentials
    (id, owner_id, name, provider, encrypted_payload, encryption_key_version, metadata)
    values (${credential}, ${home.userId}, 'Runner account', 'mcp', ${Buffer.from("not carried")}, 1,
      '{"accountIdentifier":"local-account"}')`.execute(database);
  await sql`insert into integration_connections
    (id, owner_user_id, connection_kind, provider, connection_method, status, display_name,
     capabilities, integration_server_id, runner_id, credential_id, account_identifier)
    values (${connection}, ${home.userId}, 'computer', 'mcp', 'computer', 'connected', 'Runner',
      '[]', ${runner.id}, ${home.runnerId}, ${credential}, 'local-account')`.execute(database);
  await expect(migrateToLatest(database, beforePluginCutover)).rejects.toHaveProperty(
    "cause.message",
    expect.stringContaining("a Runner integration still has a dependent record"),
  );
  expect(
    await database
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationConnections")
      .select("id")
      .execute(),
  ).toEqual([{ id: connection }]);
  await sql`update credentials set encrypted_payload = ${encrypted} where id = ${credential}`.execute(
    database,
  );
  await migrateToLatest(database, beforePluginCutover);
  expect(
    await database
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationConnections")
      .select("id")
      .execute(),
  ).toEqual([]);
  expect(await database.selectFrom("pluginServerSecrets").selectAll().execute()).toMatchObject([
    { pluginId, sealedRecordId: runner.id, encryptedPayload: encrypted },
  ]);
});

async function seedRunnerAccessRequest(
  installationId: FinalCutoverFixture["installationId"],
  requestedServerId: FinalCutoverFixture["runner"]["id"] | null,
  status: "pending" | "declined",
) {
  const id = createId("request");
  const payload = {
    kind: "integration.access",
    access: "read",
    installationId,
    manifest: null,
    reason: "Read the notes",
    requestedConnectionId: null,
    requestedServerId,
  };
  const presentation = {
    kind: "external",
    title: "Machine tools access",
    subject: { kind: "integration-installation", id: installationId },
  };
  await sql`insert into requests
    (id, kind, status, mode, originating_thread_id, originating_run_id, call_id, requested_by, required_actor,
     presentation, payload, resolved_at, resolved_by, response)
    values (${id}, 'integration.access', ${status}, 'durable', ${home.threadId}, ${home.runId}, ${id},
      ${home.userId}, 'requester', ${jsonValue(presentation)}::jsonb, ${jsonValue(payload)}::jsonb,
      ${status === "declined" ? publishedAt : null},
      ${status === "declined" ? home.userId : null},
      ${status === "declined" ? JSON.stringify({ kind: "external", value: { decision: "declined" } }) : null}::jsonb)`.execute(
    database,
  );
  await sql`insert into integration_request_details (request_id, installation_id, requested_server_id, access)
    values (${id}, ${installationId}, ${requestedServerId}, 'read')`.execute(database);
  return id;
}

it("retargets a pending Runner access Request and detaches the terminal Request's details", async () => {
  const { installationId, pluginId, runner } = await finalCutoverFixture();
  const pending = await seedRunnerAccessRequest(installationId, runner.id, "pending");
  const terminal = await seedRunnerAccessRequest(installationId, runner.id, "declined");
  await migrateToLatest(database, beforePluginCutover);
  const requests = new OpensteerStore(database).requests;
  expect(await requests.get(pending)).toMatchObject({
    id: pending,
    status: "pending",
    originatingRunId: home.runId,
    kind: "person.question",
    command: {
      // 0189_plugin_final_cutover_contract proposed Read-only; 0190_plugin_access_off_or_all
      // proposes All, what approving it now does.
      command: { type: "plugins.access.set", pluginId, access: "all" },
      governs: { kind: "plugin", id: pluginId },
    },
  });
  expect(await requests.get(terminal)).toMatchObject({
    id: terminal,
    status: "declined",
    kind: "integration.access",
    resolvedAt: publishedAt.toISOString(),
  });
  expect(
    await database
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationRequestDetails")
      .selectAll()
      .execute(),
  ).toMatchObject([
    { installationId: null, requestedServerId: null },
    { installationId: null, requestedServerId: null },
  ]);
});

it("keeps a pending installation-wide request answerable when its servers become separate plugins", async () => {
  const { installationId, pluginId, runner } = await finalCutoverFixture();
  const sibling = createIntegrationId("server");
  await sql`insert into integration_servers
    (id, installation_id, name, transport, connection_requirement, status, tool_generation)
    select ${sibling}, installation_id, 'other', transport, connection_requirement, 'active', tool_generation
    from integration_servers where id = ${runner.id}`.execute(database);
  const pending = await seedRunnerAccessRequest(installationId, null, "pending");
  await migrateToLatest(database, beforePluginCutover);
  const requests = new OpensteerStore(database).requests;
  const request = await requests.get(pending);
  const siblingPlugin = await migratedServerId(sibling);
  expect(siblingPlugin).toBeDefined();
  expect(request).toMatchObject({
    kind: "person.question",
    status: "pending",
    presentation: {
      kind: "form",
      fields: [
        {
          id: "plugin",
          choices: expect.arrayContaining([
            expect.objectContaining({ value: pluginId }),
            expect.objectContaining({ value: siblingPlugin }),
          ]),
        },
      ],
    },
  });
  const response = { kind: "form" as const, answers: { plugin: [pluginId] } };
  await expect(
    requests.answerPersonQuestion({
      requestId: pending,
      expectedRevision: (await requests.revision(pending))!,
      resolvedBy: home.userId,
      response,
    }),
  ).resolves.toMatchObject({ request: { status: "fulfilled", response } });
});

it("discards expired and unexpired server-only prompts while retaining a device app prompt", async () => {
  const { runner } = await finalCutoverFixture();
  const expired = randomUUID();
  const unexpired = randomUUID();
  const app = randomUUID();
  for (const [id, kind, expiry] of [
    [expired, "server", sql`now() - interval '1 day'`],
    [unexpired, "server", sql`now() + interval '1 day'`],
    [app, "app", sql`now() + interval '1 day'`],
  ] as const) {
    const provider = kind === "server" ? runner.id : "apple-calendar";
    const server =
      kind === "server"
        ? JSON.stringify({
            installationTitle: "Machine tools",
            name: "approved",
            launch: runner.launch,
            serverId: runner.id,
          })
        : null;
    await sql`insert into computer_app_setup_requests
      (id, kind, deployment_id, owner_user_id, runner_id, definition_id, definition_digest, access, server, expires_at)
      select ${id}, ${kind}, id, ${home.userId}, ${home.runnerId}, ${provider}, ${sha}, 'read-write',
        ${server}::jsonb, ${expiry} from deployments`.execute(database);
  }
  await migrateToLatest(database, beforePluginCutover);
  expect(
    await database
      .withTables<PrePluginTables>()
      .selectFrom("computerAppSetupRequests")
      .select(["id", "kind"])
      .execute(),
  ).toEqual([{ id: app, kind: "app" }]);
});

it.each([
  ["hosted migration is missing", () => sql`create table app_hosted_deployments (id text)`],
  [
    "app identity or active version differs",
    ({ id }) => sql`update plugin_registry_plugins set name = 'Different' where id = ${id}`,
  ],
  [
    "app version payload or receipt differs",
    ({ id }) =>
      sql`update plugin_registry_versions set pages = jsonb_set(pages, '{sizeBytes}', '7') where plugin_id = ${id}`,
  ],
  [
    "active version is missing or pruned",
    ({ engine }) =>
      sql`update plugin_registry_versions set pruned_at = now() where plugin_id = ${engine}`,
  ],
  [
    "app server placement differs",
    ({ id }) => sql`update plugin_servers set generation = generation + 1 where plugin_id = ${id}`,
  ],
  [
    "app access differs",
    ({ appAccessId }) => sql`delete from plugin_access where id = ${appAccessId}`,
  ],
  ["plugin KV is missing app data", ({ id }) => sql`delete from plugin_kv where plugin_id = ${id}`],
  [
    "package or package version differs",
    ({ pluginId }) =>
      sql`update plugin_registry_versions set package_digest = 'wrong' where plugin_id = ${pluginId}`,
  ],
  [
    "Runner server differs",
    ({ pluginId }) =>
      sql`update plugin_servers set generation = generation + 1 where plugin_id = ${pluginId}`,
  ],
  [
    "Runner secret or authenticated record ID differs",
    ({ pluginId }) =>
      sql`update plugin_server_secrets set sealed_record_id = 'wrong' where plugin_id = ${pluginId}`,
  ],
  [
    "Runner tool catalogue differs",
    ({ toolId }) => sql`delete from plugin_server_tools where id = ${toolId}`,
  ],
  [
    "Runner tool definitions differ",
    ({ pluginId }) => sql`delete from plugin_server_tool_definitions where plugin_id = ${pluginId}`,
  ],
  [
    "component is not settled",
    ({ id }) =>
      sql`insert into plugin_server_components (plugin_id, owner_id, backend_id, kind, pending_key)
      values (${id}, ${home.userId}, ${id}, 'app', 'in-progress')`,
  ],
  [
    "engine catalogue differs",
    ({ engine }) => sql`update plugin_registry_plugins set name = 'Wrong' where id = ${engine}`,
  ],
  [
    "grant or operation names a legacy plugin",
    ({ connectionId }) =>
      sql`update agent_connections set "grant" = ${JSON.stringify({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            access: "read",
            target: { kind: "local-server", serverId: createIntegrationId("server") },
          },
        ],
      })}::jsonb where id = ${connectionId}`,
  ],
  [
    "open attempt has no canonical resource",
    ({ connectionId }) =>
      sql`insert into plugin_server_attempts
      (id, connection_id, admitted_grant_revision, admitted_access_mode, backend,
       resource_id, generation, runner_id, runner_boot_id, runner_connection_id)
      values (${randomUUID()}, ${connectionId}, 1, 'auto', 'mcp', 'isv_missing', 1,
        ${home.runnerId}, 'boot', 'stream')`,
  ],
  [
    "a Runner integration still has a dependent record",
    ({ installationId }) =>
      sql`insert into integration_grants (id, owner_user_id, installation_id, access, alias, is_default, status, created_by)
      values (${createIntegrationId("grant")}, ${home.userId}, ${installationId}, 'unsupported', 'Retained', false, 'active', ${home.userId})`,
  ],
  [
    "transcript plugin reference is missing",
    ({ id }) => sql`update transcript_items set app_id = ${`${id}-missing`} where app_id = ${id}`,
  ],
  [
    "open tab plugin reference is missing",
    ({ id }) =>
      sql`insert into personal_tabs (id, owner_id, kind, computer_id, title, app_id, opened_by)
      values (${createId("tab")}, ${home.userId}, 'app', ${home.runnerId}, 'Missing', ${`${id}-missing`}, '{"kind":"person"}')`,
  ],
  [
    "server setup requests remain",
    ({ runner }) =>
      sql`insert into computer_app_setup_requests
      (id, kind, deployment_id, owner_user_id, runner_id, definition_id, definition_digest, access, server, expires_at)
      select ${randomUUID()}, 'server', id, ${home.userId}, ${home.runnerId}, ${runner.id}, ${sha}, 'read-write',
        ${JSON.stringify({ installationTitle: "Machine tools", name: "approved", launch: runner.launch, serverId: "unmatched" })}::jsonb,
        now() + interval '1 day'
      from deployments`,
  ],
] satisfies [string, (fixture: FinalCutoverFixture) => ReturnType<typeof sql>][])(
  "rejects %s and keeps the source rows",
  async (reason, damage) => {
    const fixture = await finalCutoverFixture();
    if (reason === "transcript plugin reference is missing") {
      await sql`alter table transcript_items drop constraint transcript_items_app_id_fkey`.execute(
        database,
      );
      await sql`insert into transcript_items (id, thread_id, kind, app_id, position, visible, is_turn_start, view, created_at)
      values (${`app:${fixture.id}`}, ${home.threadId}, 'app', ${fixture.id}, 1, true, false,
        '{"title":"Lost page","version":1}', ${publishedAt})`.execute(database);
    }
    await damage(fixture).execute(database);
    await expect(migrateToLatest(database, beforePluginCutover)).rejects.toHaveProperty(
      "cause.message",
      expect.stringContaining(reason),
    );
    expect(
      await historicalPluginSchema(database)
        .selectFrom("apps")
        .select("id")
        .where("id", "=", fixture.id)
        .execute(),
    ).toEqual([{ id: fixture.id }]);
    expect(
      await historicalPluginSchema(database)
        .selectFrom("appVersions")
        .select("sha256")
        .where("appId", "=", fixture.id)
        .execute(),
    ).toEqual([{ sha256: sha }]);
    expect(
      (
        await sql`select 1 from kysely_migration where name = ${pluginFinalCutoverMigrationName}`.execute(
          database,
        )
      ).rows,
    ).toEqual([]);
  },
);
