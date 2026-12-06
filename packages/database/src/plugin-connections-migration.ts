import { sql, type Kysely } from "kysely";

export const pluginConnectionsMigrationName = "0151_plugin_connections_contract";

export async function applyPluginConnections(database: Kysely<unknown>): Promise<void> {
  await sql`
    -- The registry backfill may have queued its active-version checks in this transaction.
    set constraints plugin_registry_plugins_id_active_version_fkey immediate;
    alter table plugin_registry_plugins add column activation_generation integer not null default 1;
    set constraints plugin_registry_plugins_id_active_version_fkey deferred;

    create function advance_plugin_activation_generation() returns trigger language plpgsql as $$
    begin
      new.activation_generation := old.activation_generation + 1;
      return new;
    end $$;

    create trigger plugin_activation_generation
      before update of active_version, deleting on plugin_registry_plugins
      for each row when (old.active_version is distinct from new.active_version
        or old.deleting is distinct from new.deleting)
      execute function advance_plugin_activation_generation();

    alter table agent_connections
      add column plugin_id text,
      add column plugin_version integer,
      add column plugin_activation_generation integer,
      add column parent_connection_id text references agent_connections(id),
      add column principal_kind text generated always as (case
        when plugin_id is not null then 'plugin'
        when credential is not null then 'mcp'
        else 'chat' end) stored,
      drop constraint agent_connections_credential_kind,
      add constraint agent_connections_credential_kind check (
        (bridge_account_id is null and bridge_senders is null and plugin_id is null)
          = (credential is not null)),
      add constraint agent_connections_plugin_binding check (
        (plugin_id is null and plugin_version is null and plugin_activation_generation is null
          and parent_connection_id is null) or
        (plugin_id is not null and plugin_version is not null and plugin_version > 0
          and plugin_activation_generation is not null and plugin_activation_generation > 0
          and bridge_senders is null and bridge_account_id is null and credential is null
          and connected_at is not null and parent_connection_id is distinct from id));

    create unique index agent_connections_plugin_binding
      on agent_connections (user_id, plugin_id, plugin_version)
      where plugin_id is not null and revoked_at is null;
    create index agent_connections_plugin_parent on agent_connections (parent_connection_id, id)
      where parent_connection_id is not null;

    do $$
    declare skipped bigint;
    begin
      select count(*) into skipped
      from apps app
      left join app_versions legacy on (legacy.app_id, legacy.version) = (app.id,
        coalesce(case when app.active_version_base = app.latest_version then app.active_version end, app.latest_version))
      left join plugin_registry_plugins plugin on (plugin.id, plugin.owner_id) = (app.id, app.owner_id)
      left join plugin_registry_versions version on (version.plugin_id, version.version) = (plugin.id, plugin.active_version)
      where app.latest_version > 0 and (
        legacy.app_id is null or
        (legacy.api_access is not null and (
          legacy.api_access not in ('read', 'read-write') or plugin.id is null or plugin.deleting or
          plugin.active_version is distinct from legacy.version or version.pruned_at is not null or
          version.plugin_id is null or version.page_source is null or
          app.id !~ '^app_[0-9a-f-]{36}$')));
      if skipped > 0 then
        raise warning 'Plugin connections: skipped % malformed active app versions', skipped;
      end if;
    end $$;

    insert into agent_connections (
      id, user_id, label, client_name, access_mode, resource, created_at, connected_at,
      expires_at, "grant", consent_version, plugin_id, plugin_version, plugin_activation_generation
    )
    select 'mcn_' || gen_random_uuid()::text, app.owner_id,
      coalesce(nullif(left(btrim(app.name), 120), ''), 'Plugin'), 'Plugin',
      'approval-required', 'opensteer:plugin', now(), now(), '9999-12-31 00:00:00+00',
      '{"scope":"everything"}'::jsonb, 2, app.id, legacy.version, plugin.activation_generation
    from apps app
    join app_versions legacy on (legacy.app_id, legacy.version) = (app.id,
      coalesce(case when app.active_version_base = app.latest_version then app.active_version end, app.latest_version))
    join plugin_registry_plugins plugin on (plugin.id, plugin.owner_id, plugin.active_version)
      = (app.id, app.owner_id, legacy.version)
    join plugin_registry_versions version on (version.plugin_id, version.version) = (plugin.id, plugin.active_version)
    where legacy.api_access in ('read', 'read-write') and not plugin.deleting
      and version.pruned_at is null and version.page_source is not null
      and app.id ~ '^app_[0-9a-f-]{36}$';

    drop table ui_surfaces;
    alter table app_versions drop column api_access;

    alter table plugin_executions alter column thread_id drop not null,
      add column owner_call_digest text,
      add column owner_call_version integer,
      drop constraint plugin_executions_origin_check,
      add constraint plugin_executions_origin_check check (
        num_nonnulls(run_id, occurrence_id, watch_activation_id, agent_session_id, owner_call_digest) = 1
        and (thread_id is not null or owner_call_digest is not null)
        and (owner_call_digest is null) = (owner_call_version is null));
  `.execute(database);
}
