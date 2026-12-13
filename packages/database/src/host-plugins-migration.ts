import { sql, type Kysely } from "kysely";

export const hostPluginsMigrationName = "0203_host_plugins";

/**
 * Plugins of the newer format run on the plugin host the Home drives directly, beside the engine,
 * which keeps every existing plugin. Everything here is added, and the one check it replaces
 * accepts more: rows written before it, and a previous Home still writing, keep meaning what they
 * meant (no host code, and engine executions).
 *
 * - `plugin_versions.host` is the build a version runs on the host. A version has engine code or
 *   host code, never both; the one sandbox a host version may carry is the engine's record of its
 *   accounts (`sandbox.accountsOnly`), which runs no code.
 * - `plugin_host_builds` keeps each build's description once, by digest: several versions can
 *   share one build. `plugin_host_tools` is the active build's listing of tools, rewritten whole.
 * - `plugin_host_state` keeps when the Home next wakes a plugin, as the plugin last reported it,
 *   what it reported about starting, and why the Home stopped waking it, if it did;
 *   `plugin_host_runs` mirrors its scheduled and workflow runs, keyed by run within its job or
 *   workflow.
 * - `plugin_executions.runner` says which side runs an execution; a host one carries its call in
 *   `host_call`, the only state kept between its rounds.
 * - `plugin_host_settings` holds the values the Home generated for a plugin, sealed.
 */
export async function applyHostPlugins(database: Kysely<unknown>): Promise<void> {
  await sql`
    -- A version with only host code has a part: the check that a version has one counts host too,
    -- and accepts every row the one it replaces accepted.
    alter table plugin_versions add column host jsonb,
      drop constraint plugin_versions_check,
      add constraint plugin_versions_has_part check (
        pruned_at is not null or num_nonnulls(sandbox, host, pages, server, package_digest) > 0
      ),
      add constraint plugin_versions_one_code check (
        host is null or sandbox is null or coalesce(sandbox->'accountsOnly' = 'true'::jsonb, false)
      );

    create table plugin_host_builds (
      digest text primary key check (digest ~ '^[a-f0-9]{64}$'),
      description jsonb not null,
      created_at timestamptz not null default now()
    );

    create table plugin_host_tools (
      plugin_id text not null references plugins(id) on delete cascade,
      build text not null references plugin_host_builds(digest),
      name text not null,
      title text,
      description text,
      annotations jsonb not null,
      input_schema jsonb not null,
      output_schema jsonb,
      meta jsonb not null,
      blocked jsonb,
      listed_at timestamptz not null,
      primary key (plugin_id, name)
    );
    create index plugin_host_tools_build on plugin_host_tools(build);

    create table plugin_host_state (
      plugin_id text primary key references plugins(id) on delete cascade,
      next_wake_at timestamptz,
      failure jsonb,
      parked jsonb not null default '[]'::jsonb,
      background_stopped text,
      updated_at timestamptz not null default now()
    );
    create index plugin_host_state_next_wake on plugin_host_state(next_wake_at)
      where next_wake_at is not null;

    create table plugin_host_runs (
      plugin_id text not null references plugins(id) on delete cascade,
      kind text not null check (kind in ('workflow', 'scheduled')),
      name text not null,
      run_key text not null,
      status text not null,
      started_at timestamptz not null,
      updated_at timestamptz not null,
      wake_at timestamptz,
      error jsonb,
      payload jsonb,
      for_user text,
      state_cleared boolean not null default false,
      primary key (plugin_id, kind, name, run_key)
    );
    create index plugin_host_runs_recent on plugin_host_runs(plugin_id, kind, updated_at desc);

    alter table plugin_executions
      add column runner text not null default 'engine' check (runner in ('engine', 'host')),
      add column host_call jsonb,
      add constraint plugin_executions_host_call check ((runner = 'host') = (host_call is not null));

    create table plugin_host_settings (
      plugin_id text not null references plugins(id) on delete cascade,
      name text not null,
      encrypted_value text not null,
      updated_at timestamptz not null default now(),
      primary key (plugin_id, name)
    );
  `.execute(database);
}
