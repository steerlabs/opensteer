import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { Client } from "pg";
import { afterEach, expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { migrateToLatest } from "./migrations.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { emptyPublicSchema } from "./released-home.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

/**
 * A Home of Stable 0.1.808 upgraded by this tree. Every plugin migration test here starts from this
 * tree's own migrations filtered by name (`name < 0149_plugin_registry`), which runs this tree's
 * `0148_ui_builds_contract` first and Stable's 0149–0152 after the plugin registry: no Stable
 * Home has that ledger. This starts from the schema and ledger 0.1.808's own code made
 * (`fixtures/released-home-0.1.808.sql`, which says how), so its migrations run in the order a
 * Stable Home meets them, against the bodies 0.1.808 ran.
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

/** A shared, cloud-published page with saved data, open in a tab and shown in its task, as 0.1.808 wrote it. */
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
    values (${access}, ${app}, 'link', '{"kind":"person"}', ${at},
      'https://budget-1a2b.opensteerapp.com/?k=share')`.execute(database);
  await sql`insert into app_hosted_deployments (app_id, deployment_id, url, kind, status,
      live_version, deployed_at, updated_at)
    values (${app}, ${deployment}, 'https://budget-1a2b.opensteerapp.com', 'static', 'live', 1,
      ${at}, ${at})`.execute(database);
  await sql`insert into personal_tabs (id, owner_id, kind, computer_id, title, app_id, opened_by)
    values (${createId("tab")}, ${home.userId}, 'app', ${home.runnerId}, 'Budget', ${app},
      '{"kind":"person"}')`.execute(database);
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
