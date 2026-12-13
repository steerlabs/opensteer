import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
  AgentGrantSchema,
  createId,
  RequestPayloadSchema,
  RequestPresentationSchema,
} from "@opensteer/core";
import { IntegrationServerTransportSchema } from "@opensteer/integration-core";
import { TriggerSourceSchema } from "@opensteer/triggers/models";
import { AutomationScriptSchema } from "@opensteer/triggers/script";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import { retiredTool } from "@opensteer/protocol";
import { sql, type Kysely } from "kysely";
import { Client } from "pg";
import { afterEach, expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { migrateToLatest } from "./migrations.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
import { PluginServerStore } from "./plugin-server-store.js";
import { PluginStore } from "./plugin-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { emptyPublicSchema } from "./released-home.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { OpensteerStore } from "./store.js";
import { personTaskReader } from "./task-reader.js";
import { TriggerStore } from "./trigger-store.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

/**
 * A Home of Stable 0.1.808 upgraded by this tree. The schema is 0.1.808's own; the rows each test
 * seeds are written by hand in the shapes 0.1.808's code wrote them, each citing that code. Where a
 * payload's schema is the same in this tree as in 0.1.808 (`@opensteer/core` `requests.ts`,
 * `@opensteer/triggers` `models.ts` and `script.ts`, `@opensteer/integration-core` `models.ts`), the
 * seed is parsed with it; the rest was read against the 0.1.808 source named beside it.
 *
 * Kept for 0.1.808. Every plugin migration test in `plugin-unification-migration.integration.test.ts`
 * starts from this tree's own migrations filtered by name (`name < 0185_plugin_registry`), which
 * already includes `0184_ui_builds_contract` and the post-0.1.808 migrations (`0153`–`0183`): no
 * Stable 0.1.808 Home has that ledger (it stops at `0152_assignment_cancellation_scope`). This
 * starts from the schema and ledger 0.1.808's own code made (`fixtures/released-home-0.1.808.sql`,
 * which says how), so its migrations run in the order a Stable Home meets them, against the bodies
 * 0.1.808 ran.
 */

const owned: { clone: TestDatabase; database: Kysely<DatabaseSchema> }[] = [];
afterEach(async () => {
  for (const { clone, database } of owned.splice(0)) {
    try {
      await database.destroy();
    } finally {
      await clone.drop();
    }
  }
});

async function emptyDatabase() {
  const clone = await cloneTestDatabase("host");
  const database = createDatabase({ connectionString: clone.url });
  owned.push({ clone, database });
  return { clone, database };
}

async function loadStableHome(url: string): Promise<void> {
  const schema = await readFile(new URL("./fixtures/released-home-0.1.808.sql", import.meta.url), {
    encoding: "utf8",
  });
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(emptyPublicSchema());
    for (const part of schema.split(/\n(?=--\n-- (?:Name|Data for Name): )/u))
      await client.query(part);
  } finally {
    await client.end();
  }
}

/** Every object of the public schema, one line each, as PostgreSQL itself prints it. */
async function catalog(database: Kysely<DatabaseSchema>): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    select 'relation ' || c.relname || ' ' || c.relkind::text as line
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','p','v','m','S','f')
    union all
    select 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
      || case when a.attnotnull then ' not null' else '' end
      || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
      || case when a.attgenerated <> '' then ' generated' else '' end
    from pg_attribute a join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
    where n.nspname = 'public' and c.relkind in ('r','p','v','m','f') and a.attnum > 0
      and not a.attisdropped
    union all
    select 'constraint ' || c.relname || '.' || k.conname || ' ' || pg_get_constraintdef(k.oid)
    from pg_constraint k join pg_class c on c.oid = k.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
    union all
    select 'index ' || indexname || ' ' || indexdef from pg_indexes where schemaname = 'public'
    union all
    select 'trigger ' || c.relname || '.' || t.tgname || ' ' || pg_get_triggerdef(t.oid)
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and not t.tgisinternal
    union all
    select 'function ' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') '
      || md5(pg_get_functiondef(p.oid))
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind <> 'a'
  `.execute(database);
  return rows.map(({ line }) => line).sort();
}

/**
 * Conditions pg_dump prints with nested ANDs that PostgreSQL reads back flat: the same condition,
 * printed differently once the dump is loaded. Not a difference between the two schemas.
 */
const readBack = new Map([
  [
    "constraint team_blobs.team_blobs_check CHECK (((size_bytes >= 1) AND (size_bytes <= 104857600) AND ((received_bytes >= 0) AND (received_bytes <= size_bytes))))",
    "constraint team_blobs.team_blobs_check CHECK ((((size_bytes >= 1) AND (size_bytes <= 104857600)) AND ((received_bytes >= 0) AND (received_bytes <= size_bytes))))",
  ],
  [
    "constraint threads.threads_folder_check CHECK (((folder IS NULL) OR ((octet_length(folder) >= 1) AND (octet_length(folder) <= 1024) AND (btrim(folder) <> ''::text))))",
    "constraint threads.threads_folder_check CHECK (((folder IS NULL) OR (((octet_length(folder) >= 1) AND (octet_length(folder) <= 1024)) AND (btrim(folder) <> ''::text))))",
  ],
]);

/**
 * A shared, cloud-published page with saved data, open in a tab and shown in its task, as 0.1.808
 * wrote it: the share's `granted_by` as `app-service.ts` gives a person's (`user-session`), the
 * tab's `opened_by` as `TabOpenedBySchema` reads a person's, and the card's `view` as
 * `transcriptPreview` writes it.
 */
async function seedStableApp(database: Kysely<DatabaseSchema>) {
  const home = await seedPrivatePublisher(database);
  const app = `app_${randomUUID()}`;
  const access = randomUUID();
  const deployment = `had_${randomUUID()}`;
  const at = new Date("2026-12-01T00:00:00Z");
  await sql`insert into apps (id, owner_id, thread_id, run_id, computer_id, name, creation_key,
      latest_version, active_version, active_version_base, created_at, updated_at)
    values (${app}, ${home.userId}, ${home.threadId}, ${home.runId}, ${home.runnerId}, 'Budget',
      ${`create:${app}`}, 1, 1, 1, ${at}, ${at})`.execute(database);
  await sql`insert into app_versions (app_id, version, sha256, size_bytes, bundle, server,
      created_by_run, publish_key, api_access, created_at)
    values (${app}, 1, ${"a".repeat(64)}, 4, null, null, ${home.runId}, ${`publish:${app}`},
      'read', ${at})`.execute(database);
  await sql`insert into app_kv (app_id, key, value, size_bytes, updated_at)
    values (${app}, 'rows', '[1,2,3]', 7, ${at})`.execute(database);
  await sql`insert into app_access (id, app_id, kind, granted_by, created_at, external_link)
    values (${access}, ${app}, 'link',
      ${JSON.stringify({ kind: "user-session", userId: home.userId })}, ${at},
      'https://budget-1a2b.opensteerapp.com/?k=share')`.execute(database);
  await sql`insert into app_hosted_deployments (app_id, deployment_id, url, kind, status,
      live_version, deployed_at, updated_at)
    values (${app}, ${deployment}, 'https://budget-1a2b.opensteerapp.com', 'static', 'live', 1,
      ${at}, ${at})`.execute(database);
  await sql`insert into personal_tabs (id, owner_id, kind, computer_id, title, app_id, opened_by)
    values (${createId("tab")}, ${home.userId}, 'app', ${home.runnerId}, 'Budget', ${app},
      '"person"')`.execute(database);
  await sql`insert into transcript_items (id, thread_id, kind, app_id, position, visible,
      is_turn_start, view, created_at)
    values (${`app:${app}`}, ${home.threadId}, 'app', ${app}, 1, true, false,
      '{"title":"Budget","version":1}', ${at})`.execute(database);
  return { app, access, deployment };
}

it("takes a Stable 0.1.808 Home to exactly what a fresh install of this tree is", async () => {
  const stable = await emptyDatabase();
  await loadStableHome(stable.clone.url);
  await migrateToLatest(stable.database);

  const fresh = await emptyDatabase();
  await sql.raw(emptyPublicSchema()).execute(fresh.database);
  await migrateToLatest(fresh.database);

  const upgraded = new Set(await catalog(stable.database));
  const installed = new Set(await catalog(fresh.database));
  for (const [kept, made] of readBack) {
    expect(upgraded.delete(kept), kept).toBe(true);
    expect(installed.delete(made), made).toBe(true);
  }
  expect({
    onlyOnUpgradedStableHome: [...upgraded].filter((line) => !installed.has(line)),
    onlyOnFreshInstall: [...installed].filter((line) => !upgraded.has(line)),
  }).toEqual({ onlyOnUpgradedStableHome: [], onlyOnFreshInstall: [] });
});

it("keeps a Stable app's ID, data, share link, cloud copy, tab and transcript card", async () => {
  const stable = await emptyDatabase();
  await loadStableHome(stable.clone.url);
  const { app, access, deployment } = await seedStableApp(stable.database);
  await migrateToLatest(stable.database);
  const { database } = stable;

  expect(
    await sql`select id, active_version, latest_version from plugins where id = ${app}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([{ id: app, activeVersion: 1, latestVersion: 1 }]);
  expect(
    await sql`select key, value from plugin_kv where plugin_id = ${app}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([{ key: "rows", value: [1, 2, 3] }]);
  expect(
    await sql`select id, external_link, revoked_at from plugin_access where plugin_id = ${app}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([
    {
      id: access,
      externalLink: "https://budget-1a2b.opensteerapp.com/?k=share",
      revokedAt: null,
    },
  ]);
  expect(
    await sql`select deployment_id, url, status, live_version from plugin_hosted_deployments
      where plugin_id = ${app}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([
    {
      deploymentId: deployment,
      url: "https://budget-1a2b.opensteerapp.com",
      status: "live",
      liveVersion: 1,
    },
  ]);
  expect(
    await sql`select kind, plugin_id from personal_tabs where plugin_id = ${app}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([{ kind: "plugin", pluginId: app }]);
  expect(
    await sql`select id, kind from transcript_items where plugin_id = ${app}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([{ id: `app:${app}`, kind: "plugin" }]);
  expect((await migrateToLatest(database)).results).toEqual([]);
});

/**
 * Kept for 0.1.808: what a Stable person has besides apps, written as 0.1.808's own code wrote it.
 * A local server from a plugin package, with its sealed secrets and catalogue; an engine plugin;
 * a connection whose grant names both; an automation whose script calls tools 0.1.808 had; and a
 * Request still waiting for the person.
 */
async function seedStableEstate(database: Kysely<DatabaseSchema>) {
  const home = await seedPrivatePublisher(database);
  const at = new Date("2026-12-01T00:00:00Z");
  const sha = "a".repeat(64);
  // A plugin package, its installation and the local server it launches on the person's computer.
  const packageId = createIntegrationId("installation");
  const versionId = randomUUID();
  await sql`insert into plugins (id, name, scope, source, installed_by, current_version_id,
      setup_thread_id, created_at, updated_at)
    values (${packageId}, 'notes', 'deployment', '{"directory":"packages/notes"}', ${home.userId},
      null, ${home.threadId}, ${at}, ${at})`.execute(database);
  await sql`insert into plugin_versions (id, plugin_id, digest, manifest, package_format, created_at)
    values (${versionId}, ${packageId}, ${sha},
      '{"name":"notes","version":"1.0","skills":[]}', 'opensteer.plugin-package/2', ${at})`.execute(
    database,
  );
  await sql`update plugins set current_version_id = ${versionId} where id = ${packageId}`.execute(
    database,
  );
  // 0.1.808 `local-server-registry.ts` `install`: a plugin package's installation.
  const installationId = createIntegrationId("installation");
  await sql`insert into integration_installations (id, name, title, description, version, plugin_id,
      source_kind, trust, manifest, provenance, status, revision, created_by, updated_by, created_at,
      updated_at)
    values (${installationId}, ${`plugin-${packageId}`}, 'Notes', 'My notes', null, ${packageId},
      'plugin', 'administrator-approved', '{}', ${JSON.stringify({ snapshotDigest: sha, standard: "agent-plugins/1.0.0" })},
      'active', 1, ${home.userId}, ${home.userId}, ${at}, ${at})`.execute(database);
  const serverId = createIntegrationId("server");
  const launch = {
    type: "stdio",
    command: "node",
    args: ["serve.mjs"],
    cwd: "${PLUGIN_ROOT}",
    env: { PLUGIN_DATA: "${PLUGIN_DATA}" },
    secrets: [{ name: "TOKEN", title: "Token" }],
    pluginId: packageId,
    packageDigest: sha,
  };
  // 0.1.808 `local-server-service.ts` `pendingLocalServer`, approved.
  const transport = IntegrationServerTransportSchema.parse({
    type: "runner",
    launch,
    runnerId: home.runnerId,
  });
  await sql`insert into integration_servers (id, installation_id, name, connection_requirement,
      transport, status, status_detail, tool_generation, approved_launch_digest, created_at,
      updated_at)
    values (${serverId}, ${installationId}, 'notes', '{"kind":"none"}',
      ${JSON.stringify(transport)}, 'active', null, 2,
      ${localMcpLaunchDigest(launch as never)}, ${at}, ${at})`.execute(database);
  const sealed = Buffer.from("sealed-by-0.1.808");
  await sql`insert into integration_server_secrets (server_id, runner_id, encrypted_payload)
    values (${serverId}, ${home.runnerId}, ${sealed})`.execute(database);
  const toolId = createIntegrationId("tool");
  await sql`insert into integration_tools (id, server_id, name, title, description, input_schema,
      annotations, schema_digest, definition_names, status)
    values (${toolId}, ${serverId}, 'search', 'Search', '', '{"type":"object"}', '{}', 'digest',
      array['note'], 'active')`.execute(database);
  await sql`insert into integration_tool_definitions (server_id, definitions)
    values (${serverId}, '{"note":{"type":"string"}}')`.execute(database);

  // An engine plugin: the catalogue rows the Home reads, in the schema the engine owns.
  const engine = `app_${randomUUID()}`;
  await sql`
    create schema plugin_engine;
    create table plugin_engine.plugin_engine_deployments (
      id varchar(255) primary key, code varchar(255) not null, owner varchar(255) not null,
      build varchar(255) not null, requirements jsonb not null default '{}',
      source_commit varchar(40), file_count integer not null default 1,
      created_at timestamp not null, unique(id, code));
    create table plugin_engine.plugin_engine_apps (
      id varchar(255) primary key, owner varchar(255) not null, code varchar(255) not null,
      slug varchar(63) not null, name varchar(255) not null, active_deployment varchar(255),
      repository varchar(255), copied_from jsonb, deploy_sequence int not null default 0,
      activated_sequence int not null default 0, created_at timestamp not null,
      unique(owner, name), unique(owner, slug));
    create table plugin_engine.opensteer_resource_creations (
      owner text not null, key text not null, kind text not null, result jsonb not null,
      primary key(owner, key, kind));
  `.execute(database);
  await sql`insert into plugin_engine.plugin_engine_deployments (id, code, owner, build, created_at)
    values ('dpl_mail', 'code_mail', 'personal', 'build', ${at})`.execute(database);
  await sql`insert into plugin_engine.plugin_engine_apps (id, owner, code, slug, name,
      active_deployment, created_at)
    values (${engine}, 'personal', 'code_mail', 'mail', 'Mail', 'dpl_mail', ${at})`.execute(
    database,
  );
  await sql`insert into plugin_agent_settings (owner_user_id, plugin_id, access, author, version_authors)
    values (${home.userId}, ${engine}, 'all', 'catalog', '{"dpl_mail":"catalog"}')`.execute(
    database,
  );

  // A connected agent the person gave the local server and the engine plugin, in 0.1.808
  // `agent-grants.ts`'s shape: this tree's `AgentGrantSchema` no longer reads `local-server`.
  const connectionId = `mcn_${randomUUID()}`;
  const grant = {
    scope: "selected",
    tasks: true,
    resources: [
      { kind: "plugin", target: { kind: "local-server", serverId }, access: "read" },
      { kind: "plugin", target: { kind: "installed", pluginId: engine }, access: "read-write" },
    ],
  };
  await sql`insert into agent_connections (id, user_id, label, client_name, access_mode, resource,
      expires_at, "grant", grant_revision, consent_version, credential, connected_at)
    values (${connectionId}, ${home.userId}, 'Claude', 'Claude', 'auto', 'http://localhost/mcp',
      now() + interval '30 days', ${JSON.stringify(grant)}, 3, 2, 'oauth', ${at})`.execute(
    database,
  );

  // An automation whose saved script calls tools by the names 0.1.808 had.
  const triggerId = createId("trigger");
  const revisionId = createId("triggerRevision");
  const source = TriggerSourceSchema.parse({
    kind: "schedule",
    schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
  });
  const script = AutomationScriptSchema.parse({
    interpreter: null,
    text: [
      `opensteer tool app_start '{"appId":"${engine}"}'`,
      "opensteer tool local_server_list '{}'",
      "opensteer tool opensteer_plugin_list '{}'",
    ].join("\n"),
  });
  // 0.1.808 writes a trigger and its first revision together: the revision key is deferred.
  await database.transaction().execute(async (tx) => {
    await sql`insert into triggers (id, anchor_thread_id, created_by, idempotency_key,
        request_fingerprint, name, kind, status, current_revision_id, next_fire_at, created_at,
        updated_at)
      values (${triggerId}, ${home.threadId}, ${home.userId}, 'stable-0808', 'fp', 'Morning notes',
        'schedule', 'active', ${revisionId}, ${at}, ${at}, ${at})`.execute(tx);
    await sql`insert into trigger_revisions (id, trigger_id, ordinal, source, script, created_by)
      values (${revisionId}, ${triggerId}, 1,
        ${JSON.stringify(source)},
        ${JSON.stringify(script)}, ${home.userId})`.execute(tx);
  });

  // Requests still waiting for the person: a question, and an agent's ask for the local server.
  const question = createId("request");
  const presentation = RequestPresentationSchema.parse({
    kind: "form",
    title: "Which notebook?",
    fields: [
      {
        id: "notebook",
        prompt: "Which notebook?",
        choices: [
          { label: "Work", value: "work" },
          { label: "Home", value: "home" },
        ],
        custom: false,
        multiSelect: false,
        secret: false,
      },
    ],
  });
  const asked = RequestPayloadSchema.parse({ kind: "person.question" });
  const accessPresentation = RequestPresentationSchema.parse({
    kind: "external",
    title: "Notes access",
    subject: { kind: "integration-installation", id: installationId },
  });
  const accessPayload = RequestPayloadSchema.parse({
    kind: "integration.access",
    access: "read",
    installationId,
    manifest: null,
    reason: "Read my notes",
    requestedConnectionId: null,
    requestedServerId: serverId,
  });
  await sql`insert into requests (id, kind, status, mode, originating_thread_id, originating_run_id,
      call_id, requested_by, required_actor, presentation, payload)
    values (${question}, 'person.question', 'pending', 'durable', ${home.threadId}, ${home.runId},
      ${question}, ${home.userId}, 'requester', ${JSON.stringify(presentation)},
      ${JSON.stringify(asked)})`.execute(database);
  const access = createId("request");
  await sql`insert into requests (id, kind, status, mode, originating_thread_id, originating_run_id,
      call_id, requested_by, required_actor, presentation, payload)
    values (${access}, 'integration.access', 'pending', 'durable', ${home.threadId}, ${home.runId},
      ${access}, ${home.userId}, 'requester',
      ${JSON.stringify(accessPresentation)}, ${JSON.stringify(accessPayload)})`.execute(database);
  await sql`insert into integration_request_details (request_id, installation_id,
      requested_server_id, access)
    values (${access}, ${installationId}, ${serverId}, 'read')`.execute(database);
  return {
    home,
    packageId,
    serverId,
    launch,
    sealed,
    toolId,
    engine,
    connectionId,
    triggerId,
    script,
    question,
    access,
  };
}

it("keeps a Stable person's local servers, engine plugins, connections, automations and Requests", async () => {
  const stable = await emptyDatabase();
  await loadStableHome(stable.clone.url);
  const seeded = await seedStableEstate(stable.database);
  await migrateToLatest(stable.database);
  const { database } = stable;
  const { home } = seeded;
  const owner = home.userId;

  // The local server is a plugin of its own, still on the same computer, under the ID the Mac
  // keys its process and its data by; its sealed secrets and catalogue came with it.
  const server = await database
    .selectFrom("plugins")
    .innerJoin("pluginVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "plugins.id")
        .onRef("version.version", "=", "plugins.activeVersion"),
    )
    .select(["plugins.id", "plugins.name", "version.server"])
    .where(sql<boolean>`version.server->>'transportId' = ${seeded.serverId}`)
    .executeTakeFirstOrThrow();
  expect(server).toMatchObject({
    name: "Notes",
    server: { transportId: seeded.serverId, dataKey: seeded.packageId },
  });
  const servers = new PluginServerStore(database);
  expect(await servers.get(owner, server.id)).toMatchObject({
    computerId: home.runnerId,
    descriptor: {
      kind: "launch",
      transportId: seeded.serverId,
      launch: { command: "node", args: ["serve.mjs"], pluginId: seeded.packageId },
    },
  });
  expect(await servers.readSecrets(owner, server.id, home.runnerId, seeded.serverId)).toEqual(
    seeded.sealed,
  );
  expect(
    await database.selectFrom("pluginServerTools").select(["id", "pluginId"]).execute(),
  ).toEqual([{ id: seeded.toolId, pluginId: server.id }]);

  // The engine plugin is listed under the same ID.
  expect(await new PluginStore(database).get(owner, seeded.engine as never)).toMatchObject({
    id: seeded.engine,
    name: "Mail",
  });

  // The connection still holds both, now by plugin, at the grant revision the agent consented to.
  const [connection] = await new AgentConnectionStore(database).list(owner, {
    ids: [seeded.connectionId],
  });
  expect(connection).toMatchObject({ id: seeded.connectionId, grantRevision: expect.any(Number) });
  expect(AgentGrantSchema.safeParse(connection!.grant).success).toBe(true);
  expect(connection!.grant).toMatchObject({
    scope: "selected",
    tasks: true,
    resources: expect.arrayContaining([
      expect.objectContaining({ target: { kind: "installed", pluginId: server.id } }),
      expect.objectContaining({ target: { kind: "installed", pluginId: seeded.engine } }),
    ]),
  });

  // The automation keeps its schedule and its script, word for word; a name its script calls
  // that this tree retired is answered with what replaced it (`retiredTool`).
  const automation = await new TriggerStore(database).getForOwner(
    seeded.triggerId as never,
    owner,
    1,
    personTaskReader,
  );
  expect(automation).toMatchObject({
    trigger: { status: "active" },
    revision: { script: seeded.script },
  });
  expect(retiredTool("app_start")?.message).toBeDefined();
  expect(retiredTool("local_server_list")?.message).toBeDefined();
  expect(retiredTool("opensteer_plugin_list")).toBeUndefined();

  // Both Requests still wait for the person, and the question can be answered.
  const requests = new OpensteerStore(database).requests;
  expect(await requests.get(seeded.access)).toMatchObject({
    status: "pending",
    command: { command: { type: "plugins.access.set", pluginId: server.id, access: "all" } },
  });
  const response = { kind: "form" as const, answers: { notebook: ["work"] } };
  await expect(
    requests.answerPersonQuestion({
      requestId: seeded.question,
      expectedRevision: (await requests.revision(seeded.question))!,
      resolvedBy: owner,
      response,
    }),
  ).resolves.toMatchObject({ request: { status: "fulfilled", response } });
  expect((await migrateToLatest(database)).results).toEqual([]);
});

it("keeps a Stable person's engine plugin calls, finished and cut off, as engine calls (kept for 0.1.808)", async () => {
  const stable = await emptyDatabase();
  await loadStableHome(stable.clone.url);
  const { home, engine, connectionId } = await seedStableEstate(stable.database);
  const owner = home.userId;
  const at = new Date("2026-12-01T00:00:00Z");
  // 0.1.808 `plugin-executions.ts` records the engine process each call was sent to.
  const engineProcess = {
    pid: 62716,
    launchId: randomUUID(),
    machineId: "b".repeat(64),
    namespace: randomUUID(),
  };
  const taskCaller = `agent:${JSON.stringify([owner, "task", home.threadId])}`;
  // A call from a task's Run that finished.
  const finished = randomUUID();
  const result = {
    data: {
      status: "completed",
      execution: { ok: true, value: { rows: 4 }, toolCalls: [] },
      unavailableApps: [],
    },
    targets: [
      { write: false, plugin: engine, version: "dpl_mail", accountSelection: "c".repeat(64) },
    ],
  };
  await sql`insert into plugin_executions (id, owner_user_id, thread_id, run_id, caller, mode,
      state, result, engine_process, admitted_access_mode, created_at, updated_at)
    values (${finished}, ${owner}, ${home.threadId}, ${home.runId}, ${`${taskCaller}:${randomUUID()}`},
      'ask', 'completed', ${JSON.stringify(result)}, ${JSON.stringify(engineProcess)},
      'approval-required', ${at}, ${at})`.execute(stable.database);
  // A call from the same Run that a Home stopped without warning left waiting for the person's
  // approval, with its Request (0.1.808 `plugin-requests.ts`).
  const waiting = randomUUID();
  const interaction = `apr_${randomUUID()}`;
  const approval = createId("request");
  const presentation = {
    kind: "choice",
    title: "Mail: send",
    detail:
      "Review the exact arguments below. Earlier code in this tool or program may already have run.",
    plugin: {
      plugin: { id: engine, name: "Mail", author: "catalog" },
      decision: {
        kind: "approval",
        tool: "send",
        arguments: { to: "a@b.c" },
        executionId: waiting,
      },
    },
    options: [
      { id: "accept", hint: "allow-once", label: "Allow once" },
      { id: "decline", hint: "reject-once", label: "Decline" },
    ],
  };
  const payload = RequestPayloadSchema.parse({
    kind: "plugin.approval",
    executionId: waiting,
    interactionId: interaction,
  });
  await sql`insert into requests (id, kind, status, mode, originating_thread_id, originating_run_id,
      call_id, requested_by, required_actor, presentation, payload)
    values (${approval}, 'plugin.approval', 'pending', 'durable', ${home.threadId}, ${home.runId},
      ${`plugin:${waiting}:${interaction}`}, ${owner}, 'owner', ${JSON.stringify(presentation)},
      ${JSON.stringify(payload)})`.execute(stable.database);
  await sql`insert into plugin_executions (id, owner_user_id, thread_id, run_id, caller, mode,
      state, request_id, interaction_id, engine_process, admitted_access_mode, created_at,
      updated_at)
    values (${waiting}, ${owner}, ${home.threadId}, ${home.runId}, ${`${taskCaller}:${randomUUID()}`},
      'ask', 'waiting', ${approval}, ${interaction}, ${JSON.stringify(engineProcess)},
      'approval-required', ${at}, ${at})`.execute(stable.database);
  // A connected agent's call that was still running then, from its session (0.1.808
  // `agent-sessions.ts`).
  const session = `ags_${randomUUID()}`;
  await sql`insert into agent_sessions (id, connection_id, user_id, thread_id, status)
    values (${session}, ${connectionId}, ${owner}, ${home.threadId}, 'active')`.execute(
    stable.database,
  );
  const running = randomUUID();
  const agentCaller = `agent:${JSON.stringify([owner, "connection", connectionId, connectionId, 1])}`;
  await sql`insert into plugin_executions (id, owner_user_id, thread_id, caller, mode, state,
      connection_id, agent_session_id, admitted_grant_revision, admitted_access_mode,
      engine_process, created_at, updated_at)
    values (${running}, ${owner}, ${home.threadId}, ${`${agentCaller}:aop_${randomUUID()}`},
      'automatic', 'running', ${connectionId}, ${session}, 3, 'full-access',
      ${JSON.stringify(engineProcess)}, ${at}, ${at})`.execute(stable.database);
  await migrateToLatest(stable.database);
  const { database } = stable;

  // Each call is still the engine's, with nothing for the plugin host: the engine's recovery is
  // what settles the two left unfinished.
  expect(
    await sql`select id, state, runner, host_call, run_id, request_id, originating_connection_id,
        result, engine_process from plugin_executions order by created_at, id`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual(
    [
      {
        id: finished,
        state: "completed",
        runner: "engine",
        hostCall: null,
        runId: home.runId,
        requestId: null,
        originatingConnectionId: null,
        result,
        engineProcess,
      },
      {
        id: waiting,
        state: "waiting",
        runner: "engine",
        hostCall: null,
        runId: home.runId,
        requestId: approval,
        originatingConnectionId: null,
        result: null,
        engineProcess,
      },
      {
        id: running,
        state: "running",
        runner: "engine",
        hostCall: null,
        runId: null,
        requestId: null,
        originatingConnectionId: connectionId,
        result: null,
        engineProcess,
      },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
  expect(
    (await new PluginAgentStore(database).unfinished())
      .map(({ id, runner }) => ({ id, runner }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual(
    [
      { id: waiting, runner: "engine" },
      { id: running, runner: "engine" },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
  // The engine plugin's versions carry no plugin host part.
  expect(
    await sql`select host from plugin_versions where plugin_id = ${engine}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([{ host: null }]);
  expect((await migrateToLatest(database)).results).toEqual([]);
});

it("keeps a Stable server app's ID, computer, folder, command and data (kept for 0.1.808)", async () => {
  const stable = await emptyDatabase();
  await loadStableHome(stable.clone.url);
  const home = await seedPrivatePublisher(stable.database);
  const app = `app_${randomUUID()}`;
  const at = new Date("2026-12-01T00:00:00Z");
  // As 0.1.808's `app-store.ts` publishes a server app: no page bytes, the server's spec
  // (`AppServerSpecSchema`: folder, command, persistentData), and its placement in `app_servers`.
  const spec = {
    folder: { computerId: home.runnerId, path: "/Users/person/Opensteer/apps/budget" },
    command: "node server.js",
    persistentData: true,
  };
  await sql`insert into apps (id, owner_id, thread_id, run_id, computer_id, name, creation_key,
      latest_version, active_version, active_version_base, created_at, updated_at)
    values (${app}, ${home.userId}, ${home.threadId}, ${home.runId}, ${home.runnerId}, 'Budget',
      ${`create:${app}`}, 1, 1, 1, ${at}, ${at})`.execute(stable.database);
  await sql`insert into app_versions (app_id, version, sha256, size_bytes, bundle, server,
      created_by_run, publish_key, api_access, created_at)
    values (${app}, 1, null, null, null, ${JSON.stringify(spec)}, ${home.runId},
      ${`publish:${app}`}, 'read', ${at})`.execute(stable.database);
  await sql`insert into app_servers (app_id, computer_id, port, desired_state, generation, last_error)
    values (${app}, ${home.runnerId}, 55001, 'running', 3, null)`.execute(stable.database);
  await sql`insert into app_kv (app_id, key, value, size_bytes, updated_at)
    values (${app}, 'rows', '[1,2,3]', 7, ${at})`.execute(stable.database);
  await migrateToLatest(stable.database);
  const { database } = stable;

  // The app is a plugin with a server part on the same computer, at the port and generation it
  // had, still meant to run; its data stays under the same ID.
  expect(await new PluginServerStore(database).get(home.userId, app)).toMatchObject({
    pluginId: app,
    computerId: home.runnerId,
    port: 55001,
    generation: 3,
    desiredState: "running",
    lastError: null,
    descriptor: { kind: "start", spec },
  });
  expect(
    await sql`select page_source from plugin_versions where plugin_id = ${app}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([{ pageSource: "server" }]);
  expect(
    await sql`select key, value from plugin_kv where plugin_id = ${app}`
      .execute(database)
      .then(({ rows }) => rows),
  ).toEqual([{ key: "rows", value: [1, 2, 3] }]);
  expect((await migrateToLatest(database)).results).toEqual([]);
});
