import { execFile } from "node:child_process";
import { copyFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDatabase, type DatabaseSchema } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { sql, type Kysely } from "kysely";
import { Client } from "pg";
import { beforeEach, expect, it } from "vitest";
import { postgresTools } from "../transfer/postgres-tools.test-support.js";
import { createEngineSchema } from "./engine-schema.test-support.js";

/** The sign-in step of docs/security/casa-key-custody-and-verification.md, on a Home's own tables. */

const script = fileURLToPath(
  new URL("../../../../scripts/security/reset-restored-personal-oauth.sql", import.meta.url),
);

/** Every row of these belongs to a sign-in, finished or not, so the step leaves none. */
const ended = [
  "plugin_engine.opensteer_oauth_connections",
  "plugin_engine.plugin_engine_account_connections",
  "plugin_engine.plugin_engine_oauth_attempts",
  "plugin_engine.plugin_engine_oauth_grants",
  "public.integration_auth_attempts",
  "public.plugin_oauth_records",
];

/** Plugin tables with a column or name like a secret's that the step leaves, and what they hold. */
const kept = {
  "plugin_engine.plugin_engine_accounts": "accounts; only those signed in with OAuth are emptied",
  "plugin_engine.plugin_engine_event_subscriptions": "signing secrets of event subscribers",
  "plugin_engine.plugin_engine_events": "event data",
  "plugin_engine.plugin_engine_oauth_clients": "an app's registration at a service",
  "plugin_engine.plugin_engine_stored_oauth_client_credentials": "which client holds which secret",
  "plugin_engine.plugin_engine_stored_oauth_clients": "an app's registration at a service",
  "plugin_engine.plugin_engine_tool_approvals": "a tool call waiting for an answer",
  "plugin_engine.plugin_engine_webhooks": "signing secrets of webhooks",
  "plugin_engine.plugin_engine_workflow_runs": "a workflow's input and result",
  "public.plugin_host_settings": "values the Home generated for a plugin",
  "public.plugin_server_secrets": "settings a person entered for a plugin's server",
};

/** The Home's own such tables: people, computers, chat channels, teams and automations, not plugin sign-ins. */
const keptByHome = [
  "public.agent_connection_tokens",
  "public.agent_connections",
  "public.agent_home_instructions",
  "public.auth_accounts",
  "public.auth_jwks",
  "public.auth_sessions",
  "public.bridge_deliveries",
  "public.browser_sign_ins",
  "public.browser_sources",
  "public.channel_connections",
  "public.channel_ingress_events",
  "public.commands",
  // Its key at the company, and what the company gave. One the company no longer knows leads to
  // "Join again"; without the row the Home would forget the company's rules.
  "public.company_connection",
  "public.credential_access_audit",
  "public.credential_vault_canaries",
  "public.credentials",
  "public.deployments",
  "public.host_account_adoption_proofs",
  "public.host_oauth_access_tokens",
  "public.host_oauth_client_assertions",
  "public.host_oauth_client_resources",
  "public.host_oauth_clients",
  "public.host_oauth_consents",
  "public.host_oauth_refresh_tokens",
  "public.host_oauth_resources",
  "public.main_computer",
  "public.notification_preview_keys",
  "public.owner_enrollments",
  "public.personal_account_link_keys",
  "public.personal_remote_account_link",
  "public.personal_team_links",
  "public.provider_sessions",
  "public.runner_enrollments",
  "public.runner_event_receipts",
  "public.runners",
  "public.runs",
  "public.team_installation",
  "public.team_invites",
  "public.team_links",
  "public.team_partner_invites",
  "public.team_partner_links",
  "public.tool_calls",
  "public.tool_output_images",
  "public.trigger_occurrences",
  "public.triggers",
];

let url: string;
let directory: string;
let bin: string;
let database: Kysely<DatabaseSchema>;

beforeEach(async (context) => {
  const clone = await cloneTestDatabase("host");
  url = clone.url;
  database = createDatabase<DatabaseSchema>({ connectionString: url });
  directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-restored-home-")));
  bin = await postgresTools(directory);
  context.onTestFinished(async () => {
    try {
      await database.destroy();
    } finally {
      await clone.drop();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

/**
 * Runs the step as the document says: on a cluster that has the restore marker, and with the Home
 * stopped unless it is `running`.
 */
async function reset(running = false) {
  if (!running) await database.destroy();
  const server = new URL(url);
  const name = server.pathname.slice(1);
  server.pathname = "/postgres";
  const admin = new Client({ connectionString: server.toString() });
  await admin.connect();
  try {
    // One marker serves the whole server, so another run that shares it waits here.
    await admin.query("select pg_advisory_lock(735158024)");
    const { rows } = await admin.query<{ marker: string }>(
      "select current_setting('data_directory') || '/opensteer-oauth-restore-required' as marker",
    );
    const marker = rows[0]!.marker;
    // A closed connection leaves the server's list a moment later.
    if (!running)
      await expect
        .poll(
          async () =>
            (await admin.query("select from pg_stat_activity where datname = $1", [name])).rowCount,
        )
        .toBe(0);
    // The tools can run in a container that sees only the temporary folder.
    const file = join(directory, "reset.sql");
    await copyFile(script, file);
    try {
      await admin.query(`copy (select '') to '${marker}'`);
      return await promisify(execFile)(join(bin, "psql"), [
        "-X",
        "--no-password",
        "--set=ON_ERROR_STOP=1",
        "--dbname",
        url,
        "--file",
        file,
      ]);
    } finally {
      await admin.query(`copy (select '') to program 'rm -f "${marker}"'`);
    }
  } finally {
    await admin.end();
    if (!running) database = createDatabase<DatabaseSchema>({ connectionString: url });
  }
}

/** One signed-in account, one with an API key, and a sign-in the person has not finished. */
async function signIn() {
  const { userId } = await seedPersonalFixture(database, "/tmp/restored-home-sign-ins");
  await sql`
    insert into public.plugin_oauth_records (id, owner_user_id, encrypted_payload)
      values ('session', ${userId}, 'sealed session'),
        ('own-app-address', ${userId}, 'sealed date')`.execute(database);
  await sql`
    insert into public.integration_auth_attempts (id, flow, owner_user_id, state_hash,
        launch_ticket_hash, encrypted_payload, encryption_key_version, status, surface, expires_at)
      values ('attempt', 'provider-oauth', ${userId}, 'state', 'ticket', 'sealed attempt', 1,
        'launched', 'web', now() + interval '10 minutes')`.execute(database);
}
async function signInPlugins() {
  await signIn();
  for (const statement of [
    sql`insert into plugin_engine.plugin_engine_providers (id, definition) values ('service', '{}')`,
    sql`insert into plugin_engine.plugin_engine_accounts
        (id, owner, provider, method, label, encrypted_credentials, created_at)
      values ('oauth', 'personal', 'service', 'oauth', 'Work', 'sealed access token', now()),
        ('key', 'personal', 'service', 'key', 'Key', 'sealed API key', now())`,
    sql`insert into plugin_engine.plugin_engine_oauth_grants (id, encrypted, status, updated_at)
      values ('oauth', 'sealed refresh token', 'ready_1', now())`,
    sql`insert into plugin_engine.plugin_engine_oauth_attempts (id, encrypted, expires_at, status)
      values ('pending', 'sealed state', now() + interval '10 minutes', 'pending')`,
    sql`insert into plugin_engine.plugin_engine_account_connections
        (id, owner, provider, state, revision, oauth_attempt, created_at, expires_at, target)
      values ('connection', 'personal', 'service', '{}', '1', 'pending', now(),
        now() + interval '10 minutes', '{}')`,
    sql`insert into plugin_engine.opensteer_oauth_connections
        (connection, app, requirement, scope, consent, local_attempt)
      values ('connection', 'app', 'service', 'user', '{}', 'attempt')`,
  ])
    await statement.execute(database);
}

const accounts = async () =>
  (
    await sql<{ id: string; credentials: string }>`
      select id, convert_from(encrypted_credentials, 'UTF8') as credentials
      from plugin_engine.plugin_engine_accounts order by id`.execute(database)
  ).rows;

/** The tables of `names` that still hold a row of a sign-in. */
async function filled(names: readonly string[]) {
  const found: string[] = [];
  for (const name of names) {
    const { rows } = await sql`select 1 from ${sql.table(name)} item
      where to_jsonb(item)->>'id' is distinct from 'own-app-address' limit 1`.execute(database);
    if (rows.length > 0) found.push(name);
  }
  return found;
}

it("ends every plugin sign-in of a restored Home and keeps its accounts and API keys", async () => {
  await createEngineSchema(url);
  await signInPlugins();
  expect(await filled(ended)).toEqual(ended);

  await reset();

  expect(await filled(ended)).toEqual([]);
  expect(await accounts()).toEqual([
    { id: "key", credentials: "sealed API key" },
    { id: "oauth", credentials: "" },
  ]);
});

it("keeps the date that decides which callback address a saved OAuth app uses", async () => {
  await signIn();

  await reset();

  expect((await sql`select id from public.plugin_oauth_records`.execute(database)).rows).toEqual([
    { id: "own-app-address" },
  ]);
});

it("changes nothing and fails while a Home is connected to the database", async () => {
  await createEngineSchema(url);
  await signInPlugins();

  await expect(reset(true)).rejects.toMatchObject({
    code: 3,
    stderr: expect.stringContaining("requires the only connection to this database"),
  });

  expect(await filled(ended)).toEqual(ended);
});

it("ends the Home's own plugin sign-ins where the plugin engine never ran", async () => {
  await signIn();

  const { stderr } = await reset();

  expect(stderr).toContain("NOTICE:  This Home has never used the plugin engine");
  expect(await filled(ended.filter((name) => name.startsWith("public.")))).toEqual([]);
});

it.each(ended.concat("plugin_engine.plugin_engine_accounts"))(
  "changes nothing and fails without %s",
  async (name) => {
    await createEngineSchema(url);
    await signInPlugins();
    const table = name.split(".")[1]!;
    await sql`alter table ${sql.table(name)} rename to ${sql.id(`${table}_moved`)}`.execute(
      database,
    );

    await expect(reset()).rejects.toMatchObject({
      code: 3,
      stderr: expect.stringMatching(new RegExp(`requires manual OAuth recovery.*${name}`, "u")),
    });

    const others = ended.filter((other) => other !== name);
    expect(await filled(others)).toEqual(others);
  },
);

it("changes nothing and fails when the engine's tables are in another schema", async () => {
  await createEngineSchema(url);
  await signInPlugins();
  await sql`alter schema plugin_engine rename to elsewhere`.execute(database);

  await expect(reset()).rejects.toMatchObject({
    code: 3,
    stderr: expect.stringContaining("requires manual OAuth recovery"),
  });

  const home = ended.filter((name) => name.startsWith("public."));
  expect(await filled(home)).toEqual(home);
});

it("knows what every table with a column or name like a secret's holds", async () => {
  await createEngineSchema(url);
  const { rows } = await sql<{ name: string }>`
    select distinct columns.table_schema || '.' || columns.table_name as name
    from information_schema.columns columns
    join information_schema.tables tables using (table_schema, table_name)
    where tables.table_type = 'BASE TABLE' and columns.table_schema in ('plugin_engine', 'public')
      and columns.data_type in ('bytea', 'text', 'character varying', 'json', 'jsonb')
      and (columns.data_type = 'bytea' or columns.table_name || ' ' || columns.column_name
        ~ '(token|secret|credential|encrypted|sealed|password|private_key|verifier|pkce|device_code|oauth|sign_?in|refresh)')
    order by 1`.execute(database);
  // A new table here holds plugin sign-ins, and the step ends them, or it is listed as kept.
  expect(rows.map(({ name }) => name)).toEqual(
    [...ended, ...Object.keys(kept), ...keptByHome].sort(),
  );
});
