import { sql, type Kysely } from "kysely";

/** Provisional number, assigned when the stages merge. A contract: it drops the legacy tables. */
export const pluginHostedVersionsMigrationName = "0152_hosted_plugin_versions_contract";

/**
 * The hosted cutover. The plugin's hosted row is written directly (the legacy `app_hosted_*`
 * tables and their adapter go), names only versions of its own plugin, and every hosted attempt is
 * a durable plugin attempt: the person's, or one charged to an agent connection for Disconnect.
 * Each hosted version pins the exact source it ships, so a rollback ships the same bytes.
 */
export async function applyPluginHostedVersions(database: Kysely<unknown>) {
  await sql`
    -- The registry backfill can run in this same transaction and leave these keys queued.
    set constraints plugin_hosted_deployments_plugin_id_fkey immediate;

    drop trigger mirror_registry_app_data on app_hosted_deployments;
    drop trigger mirror_registry_app_data on app_hosted_cleanup_queue;
    drop table app_hosted_cleanup_queue;
    drop table app_hosted_deployments;

    -- A hosted attempt belongs to the attempts table; these columns only ever repeated it.
    alter table plugin_hosted_deployments drop column operation_connection_id;
    alter table plugin_hosted_cleanup_queue drop column operation_id;
    -- Version refs written before the cutover are kept as they are; every later write is checked.
    alter table plugin_hosted_deployments
      add constraint plugin_hosted_deployments_live_version_fkey
        foreign key (plugin_id, live_version) references plugin_registry_versions(plugin_id, version)
        deferrable initially deferred not valid,
      add constraint plugin_hosted_deployments_operation_version_fkey
        foreign key (plugin_id, operation_version)
        references plugin_registry_versions(plugin_id, version)
        deferrable initially deferred not valid,
      add constraint plugin_hosted_deployments_failure_version_fkey
        foreign key (plugin_id, failure_version)
        references plugin_registry_versions(plugin_id, version)
        deferrable initially deferred not valid;
    set constraints plugin_hosted_deployments_plugin_id_fkey deferred;

    -- The exact source a hosted version ships: a verified package snapshot and the archive built
    -- from it. Taken once per version, so a later edit of an in-place folder never changes it.
    create table plugin_hosted_sources (
      plugin_id text not null,
      version integer not null,
      kind text not null check (kind in ('static', 'server')),
      snapshot_digest text not null check (snapshot_digest ~ '^[0-9a-f]{64}$'),
      archive_sha256 text not null check (archive_sha256 ~ '^[0-9a-f]{64}$'),
      created_at timestamptz not null default now(),
      primary key (plugin_id, version),
      foreign key (plugin_id, version) references plugin_registry_versions(plugin_id, version)
        on delete cascade deferrable initially deferred
    );

    -- Hosted attempts: the operation ID is the attempt's ID, the plugin its resource and the
    -- version its generation. A person's attempt has no connection; none has a Runner.
    alter table plugin_server_attempts drop constraint plugin_server_attempts_backend_check;
    alter table plugin_server_attempts add constraint plugin_server_attempts_backend_check
      check (backend in ('http', 'mcp', 'http-mcp', 'hosted'));
    alter table plugin_server_attempts
      alter column connection_id drop not null,
      alter column admitted_grant_revision drop not null,
      alter column admitted_access_mode drop not null,
      alter column runner_id drop not null,
      alter column runner_boot_id drop not null,
      alter column runner_connection_id drop not null,
      add column source_digest text,
      add column outcome text check (outcome in ('live', 'failed', 'cancelled')),
      add column created_at timestamptz not null default now(),
      add constraint plugin_server_attempts_shape check (case when backend = 'hosted' then
          num_nulls(runner_id, runner_boot_id, runner_connection_id) = 3
          and source_digest ~ '^[0-9a-f]{64}$'
          and (connection_id is null) = (admitted_grant_revision is null)
          and (connection_id is null) = (admitted_access_mode is null)
          and (outcome is null or terminal_evidence_at is not null)
        else num_nonnulls(connection_id, admitted_grant_revision, admitted_access_mode,
          runner_id, runner_boot_id, runner_connection_id) = 6
          and source_digest is null and outcome is null end);
    -- One hosted attempt in flight per plugin, whatever started it.
    create unique index plugin_server_attempts_hosted_open on plugin_server_attempts (resource_id)
      where backend = 'hosted' and terminal_evidence_at is null;
  `.execute(database);
}
