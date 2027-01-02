import { createHash } from "node:crypto";
// Direct engine-schema dependencies: re-qualify this adapter on every import.
import { Cron, Effect, Result, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import type { ReactiveStore } from "@opensteer/plugin-engine-reactivity";
import { z } from "zod";
import pg from "pg";
import { sql, type Kysely, type RawBuilder, type Transaction } from "kysely";
import type { DatabaseSchema } from "@opensteer/database";
import {
  PluginResourceCategorySchema,
  type PluginResourceCategory,
} from "@opensteer/protocol/plugins";
import {
  EngineScheduleSettingsSchema,
  type EngineScheduledRunSchema,
} from "./engine-feature-schemas.js";
import { pluginOwnerId } from "./engine-protocol.js";
import { storedRequirements } from "./account-consent.js";

export type EngineDemand = { busy: boolean; dueInMs: number | null };

const present =
  "SELECT to_regclass('plugin_engine.plugin_engine_workflow_runs') IS NOT NULL AS present";
// The engine's own wake sources (`scheduler.nextWake`, `events.nextWake`, webhook source retries)
// plus work that needs a live process: open workflows keep their timers in workerd, and claimed
// scheduled runs finish only in the process that claimed them. Timestamps are naive UTC.
const unfinishedWorkflows =
  "EXISTS (SELECT 1 FROM plugin_engine.plugin_engine_workflow_runs WHERE status IN ('queued', 'running'))";
// `refused`: nothing of the plugins in $1 is due. Whatever of theirs is already open still ends.
const demand = (refused: boolean, home = false) => {
  const of = (app: string) => (refused ? ` AND NOT ${app} = ANY($1::text[])` : "");
  return `SELECT
  ${unfinishedWorkflows}
  ${home ? "OR EXISTS (SELECT 1 FROM plugin_engine.plugin_engine_webhook_sources)" : ""}
  OR EXISTS (SELECT 1 FROM plugin_engine.plugin_engine_schedules WHERE active_run IS NOT NULL)
  OR EXISTS (SELECT 1 FROM plugin_engine.plugin_engine_scheduled_runs WHERE status IN ('running', 'ready'))
  AS busy,
  EXTRACT(EPOCH FROM LEAST(
    (SELECT min(next_at) FROM plugin_engine.plugin_engine_schedules WHERE enabled AND active_run IS NULL${of("app")}),
    (SELECT min(expires_at) FROM plugin_engine.plugin_engine_scheduled_runs WHERE status = 'awaiting-approval'),
    (SELECT min(next_at) FROM plugin_engine.plugin_engine_event_deliveries WHERE status = 'pending'${of("(SELECT app FROM plugin_engine.plugin_engine_event_subscriptions WHERE id = subscription)")}),
    (SELECT min(lease_until) FROM plugin_engine.plugin_engine_webhook_sources WHERE status <> 'ready'${of("app")})
  ) - (now() AT TIME ZONE 'UTC')) * 1000 AS due_in_ms`;
};

/** Background work the engine has saved, read without the engine running. */
async function readEngineState<T>(
  databaseUrl: string,
  read: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await read(client);
  } finally {
    await client.end();
  }
}
export async function engineDemand(
  databaseUrl: string,
  refused: readonly string[] = [],
  home = false,
): Promise<EngineDemand> {
  return readEngineState(databaseUrl, async (client) => {
    if (!(await client.query<{ present: boolean }>(present)).rows[0]?.present)
      return { busy: false, dueInMs: null };
    const row = (
      await client.query<{ busy: boolean; due_in_ms: string | null }>(
        demand(refused.length > 0, home),
        refused.length ? [refused] : undefined,
      )
    ).rows[0];
    return {
      busy: row?.busy ?? true,
      dueInMs: row?.due_in_ms == null ? null : Number(row.due_in_ms),
    };
  });
}

/** The engine may never have started on this Home, or may still be creating its tables. */
async function pluginClaimsUnderWay(
  database: Kysely<DatabaseSchema>,
  table: string,
  active: RawBuilder<boolean>,
): Promise<number> {
  const exists = await sql<{ present: boolean }>`
    select to_regclass(${table}) is not null as present`.execute(database);
  if (!exists.rows[0]?.present) return 0;
  const { rows } = await sql<{ count: number }>`
    select count(*)::int as count from ${sql.table(table)} where ${active}`.execute(database);
  return rows[0]?.count ?? 0;
}

/**
 * Renewals of saved sign-ins the engine has under way. A move waits for them, so that the snapshot
 * has what they got. One not confirmed for the engine's `renewalLease` ended with its process.
 */
export function pluginRenewalsUnderWay(database: Kysely<DatabaseSchema>): Promise<number> {
  return pluginClaimsUnderWay(
    database,
    "plugin_engine.plugin_engine_oauth_grants",
    sql<boolean>`starts_with(status, 'refresh_')
      and updated_at > (clock_timestamp() at time zone 'UTC') - interval '20 seconds'`,
  );
}

/**
 * A switch waits for managed setup and removal through their lease. A source without a worker
 * also has a lease_until, but it only says when the source joined the queue or should retry.
 */
export function pluginWebhookChangesUnderWay(database: Kysely<DatabaseSchema>): Promise<number> {
  return pluginClaimsUnderWay(
    database,
    "plugin_engine.plugin_engine_webhook_sources",
    sql<boolean>`lease is not null and lease_until > (clock_timestamp() at time zone 'UTC')`,
  );
}

/** What each active plugin declares as its icons. */
export async function enginePluginIcons(databaseUrl: string, owner: string): Promise<unknown[]> {
  return readEngineState(databaseUrl, async (client) => {
    if (!(await client.query<{ present: boolean }>(present)).rows[0]?.present) return [];
    const { rows } = await client.query<{ icons: unknown }>(
      `SELECT deployment.requirements::jsonb->'icons' AS icons
       FROM plugin_engine.plugin_engine_apps app
       JOIN plugin_engine.plugin_engine_deployments deployment
         ON deployment.id = app.active_deployment
       WHERE app.owner = $1`,
      [owner],
    );
    return rows.map(({ icons }) => icons);
  });
}

/** The Host registry, read beside each engine table check in the same round trip. */
const registryPresent = "to_regclass('public.plugins') IS NOT NULL AS registry";

const inventoryTables = {
  apps: "plugin_engine.plugin_engine_apps",
  accounts: "plugin_engine.plugin_engine_accounts",
  signInApps: "plugin_engine.plugin_engine_stored_oauth_clients",
} as const;

export type EngineInventory = keyof typeof inventoryTables;

/** A missing table on a fresh Home, or an empty owner inventory, needs no runtime. */
export function engineInventoryEmpty(
  databaseUrl: string,
  kind: EngineInventory,
  owner: string,
): Promise<boolean> {
  const table = inventoryTables[kind];
  return readEngineState(databaseUrl, async (client) => {
    const relation = await client.query<{ present: boolean; registry: boolean }>(
      `SELECT to_regclass($1) IS NOT NULL AS present, ${registryPresent}`,
      [table],
    );
    if (relation.rows[0]?.present === false) return true;
    if (kind === "apps" && owner === pluginOwnerId && relation.rows[0]?.registry) {
      const { rows } = await client.query<{ empty: boolean }>(
        `select not exists (select 1 from public.plugins plugin
          join public.plugin_versions version
            on (version.plugin_id, version.version) = (plugin.id, plugin.active_version)
          where version.sandbox is not null and not plugin.deleting) as empty`,
      );
      return rows[0]?.empty === true;
    }
    const result = await client.query<{ empty: boolean }>(
      `SELECT NOT EXISTS (SELECT 1 FROM ${table} WHERE owner = $1) AS empty`,
      [owner],
    );
    return result.rows[0]?.empty === true;
  });
}

/** The engine has no tables until its first launch. Do this offline, before
 * even a read can wake the engine and replay work saved in the snapshot. */
export async function settleRestoredPluginWork(database: Transaction<DatabaseSchema>) {
  if (!(await sql<{ present: boolean }>`${sql.raw(present)}`.execute(database)).rows[0]?.present)
    return;
  const workflows = sql`status in ('running', 'queued')`;
  await sql`select id from plugin_engine.plugin_engine_workflow_runs
    where ${workflows} order by id for no key update`.execute(database);
  await sql`update plugin_engine.plugin_engine_workflow_runs
    set status = 'errored', failure = 'outcome_unknown'
    where ${workflows}`.execute(database);
  const runs = sql`status in ('running', 'ready', 'awaiting-approval')`;
  await sql`select id from plugin_engine.plugin_engine_scheduled_runs
    where ${runs} order by id for no key update`.execute(database);
  await sql`update plugin_engine.plugin_engine_scheduled_runs
    set status = 'interrupted', failure = 'OutcomeUnknown', finished_at = now() at time zone 'UTC'
    where ${runs}`.execute(database);
  await sql`select id from plugin_engine.plugin_engine_event_deliveries
    where status = 'pending' order by id for no key update`.execute(database);
  await sql`update plugin_engine.plugin_engine_event_deliveries
    set status = 'dropped', last_error = 'outcome_unknown', lease = null, finished_at = now() at time zone 'UTC'
    where status = 'pending'`.execute(database);
}

/** In the same transaction as the owner's Resume. The engine stores naive UTC.
 * A claimed run may already have advanced its schedule. Keep any future time. */
export async function skipRestoredPluginSchedules(
  database: Transaction<DatabaseSchema>,
  now: Date,
) {
  if (!(await sql<{ present: boolean }>`${sql.raw(present)}`.execute(database)).rows[0]?.present)
    return;
  // Lock the schedules whose active run will be cleared together with those due for a new time.
  const due = sql`enabled and (next_at <= ${now}::timestamptz at time zone 'UTC' or (active_run is not null and next_at is null))`;
  const schedules = await sql<{
    id: string;
    timing: unknown;
    due: boolean;
  }>`select id, timing, ${due} as due from plugin_engine.plugin_engine_schedules
    where active_run is not null or (${due})
    order by id for no key update`.execute(database);
  for (const row of schedules.rows) {
    if (!row.due) continue;
    const timing = EngineScheduleSettingsSchema.shape.timing.parse(row.timing);
    let next: Date;
    if (timing.kind === "interval") next = new Date(now.getTime() + timing.milliseconds);
    else {
      const cron = Cron.parse(timing.calendar.expression, timing.calendar.timezone);
      if (Result.isFailure(cron)) throw cron.failure;
      next = Cron.next(cron.success, now);
    }
    await sql`update plugin_engine.plugin_engine_schedules
      set next_at = ${next}::timestamptz at time zone 'UTC' where id = ${row.id}`.execute(database);
  }
  await sql`update plugin_engine.plugin_engine_schedules set active_run = null where active_run is not null`.execute(
    database,
  );
}

export async function hasUnfinishedPluginWorkflows(
  database: Kysely<DatabaseSchema>,
): Promise<boolean> {
  const exists = await sql<{ present: boolean }>`
    SELECT to_regclass('plugin_engine.plugin_engine_workflow_runs') IS NOT NULL AS present
  `.execute(database);
  if (!exists.rows[0]?.present) return false;
  const result = await sql<{ unfinished: boolean }>`
    SELECT ${sql.raw(unfinishedWorkflows)} AS unfinished
  `.execute(database);
  return result.rows[0]?.unfinished !== false;
}

/** Whether a workflow, a scheduled run or its approval of this plugin is open in the engine. */
export async function pluginRunsOpen(database: Kysely<DatabaseSchema>, plugin: string) {
  const exists = await sql<{ present: boolean }>`
    SELECT to_regclass('plugin_engine.plugin_engine_workflow_runs') IS NOT NULL AS present
  `.execute(database);
  if (!exists.rows[0]?.present) return false;
  const { rows } = await sql<{ open: boolean }>`
    SELECT EXISTS (SELECT 1 FROM plugin_engine.plugin_engine_workflow_runs
        WHERE app = ${plugin} AND status IN ('queued', 'running'))
      OR EXISTS (SELECT 1 FROM plugin_engine.plugin_engine_scheduled_runs
        WHERE app = ${plugin} AND status IN ('running', 'ready', 'awaiting-approval')) AS open
  `.execute(database);
  return rows[0]?.open !== false;
}

/**
 * The database, rather than a cache commit, decides which skill version a Run may pin. The
 * registry projects the Home's own engine owner; another owner, and an embedded engine without a
 * Host schema, read the engine's catalogue.
 */
export async function engineActiveVersions(
  databaseUrl: string,
  owner: string,
): Promise<ReadonlyMap<string, string>> {
  return readEngineState(databaseUrl, async (client) => {
    const schema = (
      await client.query<{ present: boolean; registry: boolean }>(`${present}, ${registryPresent}`)
    ).rows[0];
    if (!schema?.present) return new Map();
    const rows =
      schema.registry && owner === pluginOwnerId
        ? await client.query<{ id: string; active_deployment: string | null }>(
            `select plugin.id, version.sandbox->>'deploymentId' as active_deployment
             from public.plugins plugin
             join public.plugin_versions version
               on (version.plugin_id, version.version) = (plugin.id, plugin.active_version)
             where version.sandbox is not null and not plugin.deleting`,
          )
        : await client.query<{ id: string; active_deployment: string | null }>(
            `SELECT id, active_deployment FROM plugin_engine.plugin_engine_apps
             WHERE owner = $1 AND active_deployment IS NOT NULL`,
            [owner],
          );
    return new Map(
      rows.rows.flatMap((row) => (row.active_deployment ? [[row.id, row.active_deployment]] : [])),
    );
  });
}

export const engineOAuthAttempt = (sql: SqlClient.SqlClient, connection: string) =>
  sql<{
    id: string;
    encrypted: Uint8Array;
  }>`select attempt.id, attempt.encrypted from plugin_engine_oauth_attempts attempt join plugin_engine_account_connections connection on connection.oauth_attempt = attempt.id where connection.id = ${connection}`;

/** Every address (`tools.<address>`) the owner's apps hold. */
export const engineAppAddresses = (sql: SqlClient.SqlClient, owner: string) =>
  sql<{ slug: string }>`select slug from plugin_engine_apps where owner = ${owner}`;

export const lockEngineApp = (sql: SqlClient.SqlClient, app: string) =>
  sql`select id from plugin_engine_apps where id = ${app} for no key update`;

const notProvidedInstead = `and (provided or not exists (
      select from opensteer_account_links given where given.app = link.app
        and given.requirement = link.requirement and given.scope = link.scope and given.provided))`;
/**
 * An app's links, which every plugin call reads. While the company provides an account, the person's
 * own for it waits, unlisted. Without a company nothing is provided, so nothing is looked for.
 */
export const readEngineLinks = (sql: SqlClient.SqlClient, app: string, company: boolean) =>
  sql`select requirement, scope, account, consent, provided, floor(extract(epoch from created_at) * 1000)::float8 as "linkedAt"
    from opensteer_account_links link where app = ${app} ${sql.literal(company ? notProvidedInstead : "")}
    order by created_at, account`;

/** Of these accounts, or of all of them, the ones the company provides to a plugin. */
export const providedAccounts = (sql: SqlClient.SqlClient, account: string | null = null) =>
  sql<{ account: string; app: string }>`select account, app from opensteer_account_links
    where provided and (${account}::text is null or account = ${account})`;

/** Coalesce committed metadata without waiting for background activity to become quiet. */
export function backgroundResourceChanges(
  database: { readonly reactivity: ReactiveStore },
  notify: (categories: PluginResourceCategory[]) => void,
) {
  const tables = PluginResourceCategorySchema.options;
  return database.reactivity.changes.pipe(
    Stream.drop(1),
    Stream.filter((change) => tables.some((table) => change.tables.includes(table))),
    Stream.groupedWithin(100, "100 millis"),
    Stream.runForEach((changes) =>
      Effect.sync(() =>
        notify(tables.filter((table) => changes.some((change) => change.tables.includes(table)))),
      ),
    ),
  );
}

const historyPage = z.object({
  app: z.string().min(1),
  workflow: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
  live: z.boolean().optional(),
  runIds: z.array(z.string().min(1)).min(1).max(50).optional(),
});
const historyCursor = z.object({ filter: z.string(), at: z.string().min(1), id: z.string() });
const iso = (column: string) => `to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const live = "status not in ('complete', 'errored', 'terminated')";

/**
 * Newest first on (creation time, id), which never change, so a run that finishes between pages
 * is never read twice. `live` adds up to up to half a page of unfinished runs to the first page, so a
 * long-lived run older than the first page still shows; a later page can repeat one of those.
 */
export function workflowRunPage(sql: SqlClient.SqlClient, raw: unknown) {
  return Effect.gen(function* () {
    const input = yield* Effect.try(() => historyPage.parse(raw));
    const workflow = input.workflow ?? null;
    if (input.runIds) {
      const rows = yield* sql<WorkflowRunRow>`select ${sql.literal(workflowColumns)}
        from plugin_engine_workflow_runs where app = ${input.app}
          and (${workflow}::text is null or name = ${workflow})
          and id in ${sql.in(input.runIds)} order by created_at desc, id desc`;
      return { runs: rows.map(workflowRun), next: null };
    }
    const filter = digest(["workflows", input.app, workflow]);
    const cursor = yield* readCursor(input.cursor, filter);
    const lane =
      input.live && !cursor
        ? yield* sql<WorkflowRunRow>`select ${sql.literal(workflowColumns)}
            from plugin_engine_workflow_runs where app = ${input.app}
              and (${workflow}::text is null or name = ${workflow}) and ${sql.literal(live)}
            order by created_at desc, id desc limit ${Math.floor(input.limit / 2)}`
        : [];
    const rows = yield* sql<WorkflowRunRow>`select ${sql.literal(workflowColumns)}
      from plugin_engine_workflow_runs where app = ${input.app}
        and (${workflow}::text is null or name = ${workflow})
        and (${cursor?.id ?? null}::text is null
          or (created_at, id) < (${cursor?.at ?? null}::timestamp, ${cursor?.id ?? ""}))
      order by created_at desc, id desc limit ${input.limit - lane.length + 1}`;
    const page = rows.slice(0, input.limit - lane.length);
    const shown = new Set(lane.map(({ id }) => id));
    return {
      runs: [...lane, ...page.filter(({ id }) => !shown.has(id))].map(workflowRun),
      next: nextCursor(rows.length > page.length, page.at(-1), filter),
    };
  });
}

/** One page of scheduled runs, newest first on their immutable start time and id, each bounded. */
export function scheduledRunPage(
  sql: SqlClient.SqlClient,
  raw: { app: string; owner: string; limit: number; pending?: boolean; cursor?: string },
) {
  return Effect.gen(function* () {
    const filter = digest(["schedules", raw.app, raw.owner, raw.pending === true]);
    const cursor = yield* readCursor(raw.cursor, filter);
    const rows = yield* sql<
      z.infer<typeof EngineScheduledRunSchema> & { at: string }
    >`select id, schedule_id as "scheduleId",
        app, owner, name, status, ${sql.literal(iso("scheduled_at"))} as "scheduledAt",
        ${sql.literal(iso("started_at"))} as "startedAt", ${sql.literal(iso("finished_at"))} as "finishedAt",
        request_id as "requestId", ${sql.literal(iso("expires_at"))} as "expiresAt",
        left(failure, 1000) as failure, started_at::text as at
      from plugin_engine_scheduled_runs where app = ${raw.app} and owner = ${raw.owner}
        and (${raw.pending === true} = false or status = 'awaiting-approval')
        and (${cursor?.id ?? null}::text is null
          or (started_at, id) < (${cursor?.at ?? null}::timestamp, ${cursor?.id ?? ""}))
      order by started_at desc, id desc limit ${raw.limit + 1}`;
    const page = rows.slice(0, raw.limit);
    return {
      runs: page.map(({ at: _at, ...run }) => run),
      next: nextCursor(rows.length > page.length, page.at(-1), filter),
    };
  });
}

type WorkflowRunRow = {
  id: string;
  app: string;
  version: string;
  workflow: string;
  status: string;
  createdAt: string;
  failure: string | null;
  at: string;
};
// `at` is the key's own text, which casts back to the exact stored timestamp.
const workflowColumns = `id, app, deployment as version, name as workflow, status, failure,
  ${iso("created_at")} as "createdAt", created_at::text as at`;
const workflowRun = ({ at: _at, failure, ...run }: WorkflowRunRow) => ({
  ...run,
  ...(run.status === "errored" ? { error: failure ?? "errored" } : {}),
});
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const readCursor = (raw: string | undefined, filter: string) =>
  Effect.gen(function* () {
    if (!raw) return undefined;
    const cursor = yield* Effect.try(() =>
      historyCursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString())),
    );
    if (cursor.filter !== filter)
      return yield* Effect.fail(new Error("History cursor belongs to another listing"));
    return cursor;
  });
const nextCursor = (more: boolean, last: { id: string; at: string } | undefined, filter: string) =>
  more && last
    ? Buffer.from(JSON.stringify({ filter, at: last.at, id: last.id })).toString("base64url")
    : undefined;

export const migrateEngineProduct = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe(
      `
  CREATE TABLE IF NOT EXISTS opensteer_account_links (
    app text NOT NULL REFERENCES plugin_engine_apps(id) ON DELETE CASCADE,
    requirement text NOT NULL, scope text NOT NULL CHECK (scope IN ('app', 'user')),
    account text NOT NULL REFERENCES plugin_engine_accounts(id) ON DELETE CASCADE,
    consent text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (app, requirement, scope, account)
  )`,
    )
    .pipe(
      Effect.andThen(
        sql.unsafe(
          `ALTER TABLE opensteer_account_links ADD COLUMN IF NOT EXISTS provided boolean NOT NULL DEFAULT false`,
        ),
      ),
      Effect.andThen(
        sql.unsafe(
          `CREATE TABLE IF NOT EXISTS opensteer_resource_creations (owner text NOT NULL, key text NOT NULL, kind text NOT NULL, result jsonb NOT NULL, PRIMARY KEY (owner, key, kind))`,
        ),
      ),
      Effect.andThen(
        sql.unsafe(`
  CREATE TABLE IF NOT EXISTS opensteer_oauth_connections (
    connection text PRIMARY KEY, app text NOT NULL, requirement text NOT NULL,
    scope text NOT NULL, consent text NOT NULL, owner_user_id text, local_attempt text, account_binding jsonb
  )`),
      ),
    );

export const unknownEnginePageDeclarations = (
  sql: SqlClient.SqlClient,
  plugin?: string,
  deployment?: string,
) =>
  Effect.gen(function* () {
    const [schema] = yield* sql<{ present: boolean }>`
      select to_regclass('public.plugin_versions') is not null as present`;
    if (!schema?.present) return [];
    return yield* sql<{ id: string; deployment: string }>`
      select version.plugin_id as id, version.sandbox->>'deploymentId' as deployment
      from public.plugin_versions version
      join public.plugins plugin
        on (plugin.id, plugin.active_version) = (version.plugin_id, version.version)
      where version.sandbox->'hasPage' = 'null'::jsonb
        and (${plugin ?? null}::text is null or version.plugin_id = ${plugin ?? null})
        and (${deployment ?? null}::text is null or version.sandbox->>'deploymentId' = ${deployment ?? null})`;
  });

const engineStorageColumns = {
  plugin_engine_apps: ["id", "active_deployment"],
  plugin_engine_accounts: ["id"],
  plugin_engine_schedules: ["id", "enabled", "active_run", "next_at", "timing"],
  plugin_engine_scheduled_runs: [
    "id",
    "schedule_id",
    "app",
    "owner",
    "name",
    "status",
    "scheduled_at",
    "started_at",
    "finished_at",
    "request_id",
    "failure",
    "expires_at",
  ],
  plugin_engine_workflow_runs: [
    "id",
    "app",
    "deployment",
    "name",
    "status",
    "failure",
    "created_at",
  ],
  plugin_engine_event_deliveries: ["id", "status", "next_at", "last_error", "finished_at", "lease"],
  plugin_engine_webhook_sources: [
    "id",
    "status",
    "failure",
    "lease",
    "lease_until",
    "reconciled_deployment",
  ],
  plugin_engine_webhooks: ["id", "status", "revision", "failure"],
  plugin_engine_oauth_attempts: ["id", "encrypted"],
  plugin_engine_account_connections: ["id", "oauth_attempt"],
};
export function qualifyEngineStorage(sql: SqlClient.SqlClient) {
  return Effect.forEach(
    Object.entries(engineStorageColumns),
    ([table, columns]) =>
      sql
        .unsafe(`select ${columns.join(", ")} from ${table} limit 0`)
        .pipe(
          Effect.mapError(
            () =>
              new Error(
                `Plugin engine import changed storage required by the Host adapter: ${table} (${columns.join(", ")})`,
              ),
          ),
        ),
    { discard: true },
  );
}

/**
 * The engine deployment a running build belongs to, for stamping its Home calls. The active one
 * when two deployments share a build; the Host decides whether it may still call.
 */
export const engineDeploymentOfBuild = (sql: SqlClient.SqlClient, app: string, build: string) =>
  sql<{ deployment: string }>`
    select deployment.id as deployment
    from plugin_engine_deployments deployment
    join plugin_engine_apps app on app.code = deployment.code
    where app.id = ${app} and deployment.build = ${build}
    order by (deployment.id = app.active_deployment) desc
    limit 1`.pipe(Effect.map(([row]) => row?.deployment));

/** An account the engine named itself: "Default", then "Default 2". */
const unnamedAccount = /^Default(?: (\d+))?$/u;
export const isUnnamedAccount = (label: string) => unnamedAccount.test(label);
/**
 * What people call an account. One nobody named goes by who it is, or by its service until a check
 * has said, since "Default" tells it from no other.
 */
export function accountName(account: {
  readonly label: string;
  readonly identity: string | null | undefined;
  readonly service: string | null | undefined;
}): string {
  const unnamed = unnamedAccount.exec(account.label);
  if (!unnamed) return account.label;
  const { identity, service } = account;
  return identity || (service ? [service, unnamed[1]].filter(Boolean).join(" ") : account.label);
}

/** Read the active build's published tools and user links without running plugin code. */
export async function installedPluginSources(database: Kysely<DatabaseSchema>, ids: string[]) {
  if (!ids.length) return [];
  const {
    rows: [schema],
  } = await sql<{
    present: boolean;
  }>`select to_regclass('plugin_engine.opensteer_account_links') is not null as present`.execute(
    database,
  );
  if (!schema?.present) return [];
  const { rows } = await sql<{
    id: string;
    tools: { name: string; readOnly: boolean }[] | null;
    accounts: {
      accountId: string;
      label: string;
      identity: string | null;
      service: string | null;
      /** The plugin's name for the account. */
      requirement: string;
    }[];
    icons: unknown;
    takesAccounts: boolean;
  }>`
    select app.id, deployment.requirements::jsonb->'icons' as icons,
      exists(select from jsonb_each(deployment.requirements::jsonb->'accounts') required
        where required.value->>'scope'='user') as "takesAccounts",
      (select jsonb_agg(jsonb_build_object('name',name,'readOnly',read_only) order by name)
        from (select tool.name, bool_and(tool.read_only) as read_only
          from plugin_engine.plugin_engine_tool_search_listings listing
          join plugin_engine.plugin_engine_tool_search tool using(listing)
          where listing.app=app.id and listing.deployment=deployment.id and listing.superseded is null
          group by tool.name order by tool.name limit 1000) tools) as tools,
      coalesce((select jsonb_agg(jsonb_build_object('accountId',account.id,'label',account.label,
          'identity',(select coalesce(nullif(checked.info->>'email',''),nullif(checked.info->>'username',''),nullif(checked.info->>'displayName',''))
            from (select check_.account_info::jsonb as info from plugin_engine.plugin_engine_account_checks check_
              where check_.account=account.id and check_.account_info is not null and check_.info_checked_at is not null
              order by check_.info_checked_at desc limit 1) checked),
          'service',(select required.value->'definition'->>'name'
            from jsonb_each(deployment.requirements::jsonb->'accounts') required
            where required.value->>'provider'=account.provider limit 1),
          'requirement',(select min(link.requirement) from plugin_engine.opensteer_account_links link
            where link.app=app.id and link.account=account.id and link.scope='user')) order by account.id)
        from plugin_engine.plugin_engine_accounts account
        where account.id in (
          select link.account from plugin_engine.opensteer_account_links link
          where link.app=app.id and link.scope='user' and
            deployment.requirements::jsonb->'accounts'->link.requirement->>'scope'='user'
            and (deployment.requirements::jsonb->'accounts'->link.requirement->>'cardinality'='many'
              or link.account=(select latest.account from plugin_engine.opensteer_account_links latest
                where latest.app=app.id and latest.requirement=link.requirement and latest.scope='user'
                order by latest.created_at desc,latest.account desc limit 1)))), '[]') as accounts
    from plugin_engine.plugin_engine_apps app
    join plugin_engine.plugin_engine_deployments deployment on deployment.id=app.active_deployment
    where app.owner=${pluginOwnerId} and app.id=any(${ids}::text[])
  `.execute(database);
  return rows.map(({ accounts, ...row }) => ({
    ...row,
    accounts: accounts.map((account) => ({
      accountId: account.accountId,
      label: accountName(account),
      requirement: account.requirement,
    })),
  }));
}

/** What the tools of each active plugin depend on, without the engine: its version and its links. */
export async function pluginListingSources(database: Kysely<DatabaseSchema>) {
  const present = await sql<{
    present: boolean;
  }>`select to_regclass('plugin_engine.opensteer_account_links') is not null as present`.execute(
    database,
  );
  if (!present.rows[0]?.present) return [];
  const { rows } = await sql<{
    id: string;
    deployment: string;
    links: { requirement: string; scope: "app" | "user"; account: string; signIn: number }[];
  }>`
    select app.id, app.active_deployment as deployment,
      coalesce((select jsonb_agg(jsonb_build_object('requirement', link.requirement,
          'scope', link.scope, 'account', link.account, 'signIn', account.credential_generation)
          order by link.requirement, link.scope, link.account)
        from plugin_engine.opensteer_account_links link
        join plugin_engine.plugin_engine_accounts account on account.id = link.account
        where link.app = app.id), '[]') as links
    from plugin_engine.plugin_engine_apps app
    where app.owner = ${pluginOwnerId} and app.active_deployment is not null
  `.execute(database);
  return rows;
}

/** What each plugin's active version declares, and its links, without the engine. */
export async function pluginAccountRecords(database: Kysely<DatabaseSchema>, ids: string[]) {
  const records = new Map<string, ReturnType<typeof storedRequirements>>();
  if (!ids.length) return records;
  const present = await sql<{
    present: boolean;
  }>`select to_regclass('plugin_engine.opensteer_account_links') is not null as present`.execute(
    database,
  );
  if (!present.rows[0]?.present) return records;
  const { rows } = await sql<{
    id: string;
    requirements: unknown;
    links: { requirement: string; scope: string; consent: string }[];
  }>`
    select app.id, deployment.requirements::jsonb as requirements,
      coalesce((select jsonb_agg(jsonb_build_object(
          'requirement', link.requirement, 'scope', link.scope, 'consent', link.consent))
        from plugin_engine.opensteer_account_links link where link.app = app.id), '[]') as links
    from plugin_engine.plugin_engine_apps app
    join plugin_engine.plugin_engine_deployments deployment on deployment.id = app.active_deployment
    where app.owner = ${pluginOwnerId} and app.id = any(${ids}::text[])
  `.execute(database);
  for (const row of rows) records.set(row.id, storedRequirements(row.requirements, row.links));
  return records;
}
