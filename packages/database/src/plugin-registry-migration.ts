import { sql, type Kysely } from "kysely";
import { PLUGIN_REGISTRY_APPS_SQL } from "./plugin-registry-apps-migration.js";
import { PLUGIN_REGISTRY_PACKAGES_SQL } from "./plugin-registry-packages-migration.js";
import { PLUGIN_REGISTRY_ENGINE_SQL } from "./plugin-registry-engine-migration.js";

export const pluginRegistryMigrationName = "0149_plugin_registry";

const schema = `
-- The legacy package tables keep their public names until the stage 5 cutover.
create table plugin_registry_plugins (
  id text primary key,
  owner_id text not null references users(id),
  name text not null,
  namespace text,
  description text,
  source jsonb not null,
  thread_id text references threads(id) on delete set null,
  run_id text references runs(id) on delete set null,
  creation_key text,
  origin_connection_id text references agent_connections(id) on delete set null,
  latest_version integer not null default 0 check (latest_version >= 0),
  active_version integer check (active_version > 0 and active_version <= latest_version),
  active_version_base integer,
  deleting boolean not null default false,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (owner_id, namespace),
  unique (owner_id, creation_key)
);
create index plugin_registry_inventory on plugin_registry_plugins(owner_id, updated_at desc, id)
  where not deleting;
create index plugin_registry_origin on plugin_registry_plugins(origin_connection_id)
  where origin_connection_id is not null;
-- Removing a task or Run sets its references to null through these.
create index plugin_registry_thread on plugin_registry_plugins(thread_id) where thread_id is not null;
create index plugin_registry_run on plugin_registry_plugins(run_id) where run_id is not null;

create table plugin_registry_versions (
  plugin_id text not null references plugin_registry_plugins(id) on delete cascade,
  version integer not null check (version > 0),
  sandbox jsonb,
  pages jsonb,
  server jsonb,
  page_source text check (page_source in ('sandbox','pages','server')),
  package_digest text,
  package_format text,
  package_manifest jsonb,
  created_by_run text references runs(id) on delete set null,
  publish_caller_key text,
  publish_key text,
  pruned_at timestamptz,
  created_at timestamptz not null,
  primary key (plugin_id, version),
  unique (publish_caller_key, publish_key),
  check (pruned_at is not null or num_nonnulls(sandbox, pages, server, package_digest) > 0),
  check (case page_source
    when 'sandbox' then coalesce(sandbox->'hasPage' = 'true'::jsonb, false)
    when 'pages' then pages is not null
    when 'server' then coalesce(server->'page' = 'true'::jsonb, false)
    else true end)
);
create index plugin_registry_versions_run on plugin_registry_versions(created_by_run)
  where created_by_run is not null;
alter table plugin_registry_plugins add foreign key (id, active_version)
  references plugin_registry_versions(plugin_id, version) deferrable initially deferred;

-- IDs and backend version IDs are separate domains. Server mappings survive removal as
-- tombstones so receipts and selected grants never acquire a new target.
create table plugin_registry_ids (
  kind text not null check (kind in ('app','engine','package','local-server')),
  legacy_id text not null,
  plugin_id text not null unique,
  package_id text,
  primary key (kind, legacy_id)
);
create index plugin_registry_package_ids on plugin_registry_ids(package_id, legacy_id)
  where package_id is not null;
create table plugin_registry_version_ids (
  plugin_id text not null,
  legacy_version_id text not null,
  version integer not null,
  primary key (plugin_id, legacy_version_id),
  unique (plugin_id, version),
  foreign key (plugin_id, version) references plugin_registry_versions(plugin_id, version)
    on delete cascade deferrable initially deferred
);

create table plugin_servers (
  plugin_id text primary key references plugin_registry_plugins(id) on delete cascade,
  version integer,
  computer_id text not null references runners(id) on delete cascade,
  port integer check (port between 1 and 65535),
  desired_state text not null check (desired_state in ('running','stopped')),
  generation bigint not null check (generation >= 0),
  last_error text,
  updated_at timestamptz not null,
  unique (computer_id, port),
  foreign key (plugin_id, version) references plugin_registry_versions(plugin_id, version)
    deferrable initially deferred
);
create table plugin_server_secrets (
  plugin_id text not null references plugin_registry_plugins(id) on delete cascade,
  computer_id text not null,
  sealed_record_id text not null,
  encrypted_payload bytea not null,
  updated_at timestamptz not null,
  primary key (plugin_id, computer_id)
);
create table plugin_server_tools (
  id text primary key,
  plugin_id text not null,
  version integer not null,
  generation bigint not null,
  name text not null,
  title text not null,
  description text not null,
  input_schema jsonb not null,
  output_schema jsonb,
  annotations jsonb not null,
  schema_digest text not null,
  definition_names text[] not null,
  target jsonb,
  status text not null check (status in ('active','disabled')),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  foreign key (plugin_id, version) references plugin_registry_versions(plugin_id, version)
    on delete cascade deferrable initially deferred
);
-- Removing a version cascades through this.
create index plugin_server_tools_version on plugin_server_tools(plugin_id, version);
-- Retired declarations keep their IDs for receipts, even when a replacement uses the name.
create unique index plugin_server_tools_active_name on plugin_server_tools(plugin_id, version, generation, name)
  where status = 'active';
create table plugin_server_tool_definitions (
  plugin_id text not null,
  version integer not null,
  generation bigint not null,
  definitions jsonb not null,
  updated_at timestamptz not null,
  primary key (plugin_id, version, generation),
  foreign key (plugin_id, version) references plugin_registry_versions(plugin_id, version)
    on delete cascade deferrable initially deferred
);
`;

export async function applyPluginRegistry(database: Kysely<unknown>) {
  await sql.raw(schema).execute(database);
  await sql.raw(PLUGIN_REGISTRY_APPS_SQL).execute(database);
  await sql.raw(PLUGIN_REGISTRY_PACKAGES_SQL).execute(database);
  await sql.raw(PLUGIN_REGISTRY_ENGINE_SQL).execute(database);
  await sql`select public.install_engine_plugin_registry_adapter()`.execute(database);
}
