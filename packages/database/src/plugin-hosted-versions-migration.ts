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
    -- Access and KV are still mirrored until stage 5; the hosted branches had no table left.
    create or replace function mirror_registry_app_data() returns trigger language plpgsql as $$
    begin
      case tg_table_name
      when 'app_access' then
        if tg_op = 'DELETE' then delete from plugin_access where id = old.id;
        else
          insert into plugin_access
            (id, plugin_id, kind, granted_by, created_at, expires_at, revoked_at, last_used_at,
             external_link)
          values (new.id, new.app_id, new.kind, new.granted_by, new.created_at, new.expires_at,
            new.revoked_at, new.last_used_at, new.external_link)
          on conflict (id) do update set expires_at = excluded.expires_at,
            revoked_at = excluded.revoked_at, last_used_at = excluded.last_used_at,
            external_link = excluded.external_link
          where (plugin_access.expires_at, plugin_access.revoked_at, plugin_access.last_used_at,
              plugin_access.external_link)
            is distinct from (excluded.expires_at, excluded.revoked_at, excluded.last_used_at,
              excluded.external_link);
        end if;
      when 'app_kv' then
        if tg_op = 'DELETE' then delete from plugin_kv where plugin_id = old.app_id and key = old.key;
        else
          insert into plugin_kv (plugin_id, key, value, size_bytes, updated_at)
          values (new.app_id, new.key, new.value, new.size_bytes, new.updated_at)
          on conflict (plugin_id, key) do update set value = excluded.value,
            size_bytes = excluded.size_bytes, updated_at = excluded.updated_at
          where (plugin_kv.value, plugin_kv.size_bytes, plugin_kv.updated_at)
            is distinct from (excluded.value, excluded.size_bytes, excluded.updated_at);
        end if;
      end case;
      return null;
    end $$;

    -- A hosted attempt belongs to the attempts table; these columns only ever repeated it.
    alter table plugin_hosted_deployments drop column operation_connection_id;
    alter table plugin_hosted_cleanup_queue drop column operation_id;
    -- A legacy row may name a version its plugin no longer has (pruned, or an operation that
    -- never stored one). The live copy and its links stay; only the dangling name goes, and a
    -- legacy operation on a missing version is settled, so no follower can wedge on it.
    update plugin_hosted_deployments hosted set live_version = null, live_source_digest = null
      where live_version is not null and not exists (select from plugin_registry_versions version
        where version.plugin_id = hosted.plugin_id and version.version = hosted.live_version);
    update plugin_hosted_deployments hosted set operation_stage = null, operation_version = null,
        operation_started_at = null, operation_cancelling = false, operation_id = null,
        operation_source_digest = null
      where operation_version is not null and not exists (select from plugin_registry_versions
        version where version.plugin_id = hosted.plugin_id
          and version.version = hosted.operation_version);
    update plugin_hosted_deployments hosted set failure_version = null,
        failure_source_digest = null
      where failure_version is not null and not exists (select from plugin_registry_versions
        version where version.plugin_id = hosted.plugin_id
          and version.version = hosted.failure_version);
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
    alter table plugin_hosted_deployments
      validate constraint plugin_hosted_deployments_live_version_fkey;
    alter table plugin_hosted_deployments
      validate constraint plugin_hosted_deployments_operation_version_fkey;
    alter table plugin_hosted_deployments
      validate constraint plugin_hosted_deployments_failure_version_fkey;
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
