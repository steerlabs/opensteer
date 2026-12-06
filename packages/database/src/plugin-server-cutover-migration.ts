import { sql, type Kysely } from "kysely";
import {
  mirrorRegistryLocalSourceSql,
  registryApprovedServerIntent,
  registryLocalBackfillSql,
  registryLocalPackageSql,
  registryLocalSecretSql,
  registryLocalServerSql,
  registryPackageVersionProjection,
} from "./plugin-registry-packages-migration.js";

export const pluginServerCutoverMigrationName = "0150_plugin_server_cutover";

export async function applyPluginServerCutover(database: Kysely<unknown>) {
  await sql`
    alter table app_servers alter constraint app_servers_app_id_computer_id_fkey
      deferrable initially deferred;
    -- The registry backfill can run in the same transaction and leave this FK queued.
    set constraints plugin_servers_plugin_id_version_fkey immediate;
    alter table plugin_servers add column retired boolean not null default false;
    set constraints plugin_servers_plugin_id_version_fkey deferred;
    alter table plugins add column origin_connection_id text
      references agent_connections(id) on delete set null;
    alter table plugin_versions add column pages jsonb;
    alter table apps add column origin_connection_id text
      references agent_connections(id) on delete set null
  `.execute(database);
  await sql`alter table integration_servers add column runtime_version integer`.execute(database);
  // Rebuild the legacy launch projection before taking its one cutover snapshot. On Homes
  // that already applied the registry migration, the projection can lag a device or install edit.
  await sql
    .raw(
      [
        registryPackageVersionProjection(true),
        registryLocalServerSql(registryApprovedServerIntent, true),
        registryLocalPackageSql,
        registryLocalSecretSql,
        mirrorRegistryLocalSourceSql,
        registryLocalBackfillSql,
      ].join("\n"),
    )
    .execute(database);
  await sql`
    insert into plugin_registry_ids (kind, legacy_id, plugin_id)
    select distinct 'local-server', named.entry->'target'->>'serverId',
      registry_local_id('server', named.entry->'target'->>'serverId')
    from agent_connections connection
    cross join lateral jsonb_array_elements(case
      when jsonb_typeof(connection."grant"->'resources') = 'array' then connection."grant"->'resources'
      else '[]'::jsonb end) named(entry)
    where named.entry->>'kind' = 'plugin' and named.entry->'target'->>'kind' = 'local-server'
      and named.entry->'target'->>'serverId' is not null
    on conflict (kind, legacy_id) do nothing;

    -- The server selector pins a receipt to server-only authority when a version also
    -- has sandbox tools. Assign tombstone IDs to selectors for removed servers.
    insert into plugin_registry_ids (kind, legacy_id, plugin_id)
    select distinct 'local-server', operation.target->'grant'->'target'->>'serverId',
      registry_local_id('server', operation.target->'grant'->'target'->>'serverId')
    from agent_operations operation
    where operation.target->'grant'->>'kind' = 'plugin'
      and operation.target->'grant'->'target'->>'kind' = 'local-server'
      and operation.target->'grant'->'target'->>'serverId' is not null
    on conflict (kind, legacy_id) do nothing;

    update agent_operations operation set target = jsonb_set(operation.target, '{grant,target}',
      jsonb_build_object('kind', 'installed', 'pluginId', mapping.plugin_id)) ||
      jsonb_build_object('serverId', mapping.legacy_id)
    from plugin_registry_ids mapping
    where mapping.kind = 'local-server'
      and operation.target->'grant'->>'kind' = 'plugin'
      and operation.target->'grant'->'target'->>'kind' = 'local-server'
      and operation.target->'grant'->'target'->>'serverId' = mapping.legacy_id;

    update requests request set agent_operation = jsonb_set(request.agent_operation, '{target}', operation.target)
    from agent_operations operation
    where request.agent_operation->>'operationId' = operation.id and operation.target ? 'serverId';

    create function registry_canonical_grant(value jsonb) returns jsonb
      language sql stable strict as $$
      select case when value->>'scope' is distinct from 'selected'
        or jsonb_typeof(value->'resources') is distinct from 'array' then value else
        jsonb_set(value, '{resources}', coalesce((
          select jsonb_agg(entry order by (entry->>'kind') collate "C",
            (entry->'target'->>'kind') collate "C", coalesce(
              entry->'target'->>'pluginId', entry->'target'->>'serverId',
              entry->'target'->>'integrationConnectionId', entry->>'profileId',
              entry->>'sourceId', entry->>'approvalId', entry->>'deviceId') collate "C") from (
            select distinct on (entry - 'access') entry
            from (
              select case when mapping.plugin_id is not null then jsonb_set(resource.entry, '{target}',
                jsonb_build_object('kind', 'installed', 'pluginId', mapping.plugin_id))
                else resource.entry end as entry, resource.position
              from jsonb_array_elements(value->'resources') with ordinality resource(entry, position)
              left join plugin_registry_ids mapping on mapping.kind = 'local-server'
                and resource.entry->>'kind' = 'plugin'
                and resource.entry->'target'->>'kind' = 'local-server'
                and mapping.legacy_id = resource.entry->'target'->>'serverId'
            ) translated
            order by entry - 'access', (entry->>'access' = 'read-write') desc, position
          ) normalized), '[]'::jsonb)) end
    $$;

    update agent_connections set "grant" = registry_canonical_grant("grant")
      where "grant"->>'scope' = 'selected'
        and "grant"->'resources' @> '[{"kind":"plugin","target":{"kind":"local-server"}}]'::jsonb;
  `.execute(database);

  await sql`
    create table plugin_server_attempts (
      id text primary key,
      connection_id text not null references agent_connections(id) on delete cascade,
      admitted_grant_revision integer not null,
      admitted_access_mode text not null,
      thread_id text,
      backend text not null check (backend in ('http', 'mcp', 'http-mcp')),
      resource_id text not null,
      generation integer not null,
      runner_id text not null,
      runner_boot_id text not null,
      runner_connection_id text not null,
      terminal_evidence_at timestamptz,
      contact_lost_at timestamptz
    );
    create index plugin_server_attempts_connection on plugin_server_attempts (connection_id)
      where terminal_evidence_at is null or contact_lost_at is not null;
    create index plugin_server_attempts_placement on plugin_server_attempts (backend, resource_id, generation)
      where terminal_evidence_at is null;
    create index plugin_server_attempts_stream on plugin_server_attempts (runner_id, runner_connection_id)
      where terminal_evidence_at is null;

    alter table app_servers add column launch_pending boolean not null default false;
    alter table app_servers add column launch_digest text;
    alter table integration_servers add column runtime_requested boolean not null default false;
    alter table integration_servers add column runtime_failed boolean not null default false;
    alter table integration_servers add column runtime_start_key text;
    alter table integration_servers add column runtime_owner_attempt_id text;
    update integration_servers server set runtime_requested = true
    from plugin_registry_ids mapping join plugin_servers placement on placement.plugin_id = mapping.plugin_id
    where mapping.kind = 'local-server' and mapping.legacy_id = server.id and placement.desired_state = 'running';

    alter table computer_app_setup_requests add column withdrawn_at timestamptz;
    alter table computer_app_setup_requests add column withdrawal_reason text;
    update computer_app_setup_requests set withdrawn_at = now(),
      withdrawal_reason = 'Server launch reviews were retired. Start the plugin to run its server.'
      where kind = 'server' and withdrawn_at is null;
    update requests request set status = 'withdrawn', cancellation_reason = 'resource-deleted',
      resolved_at = setup.withdrawn_at, revision = request.revision + 1
    from computer_app_setup_requests setup
    where request.kind = 'computer.app.access' and request.status = 'pending'
      and setup.kind = 'server' and request.payload->>'setupRequestId' = setup.id;
    update integration_servers set status_detail = 'Stopped. Start the plugin to run its server.'
    where transport->>'type' = 'runner' and not runtime_requested and status <> 'disabled';
  `.execute(database);

  await sql
    .raw(registryLocalServerSql("and legacy.runtime_requested", true, true))
    .execute(database);
  await sql`
    update apps set origin_connection_id = plugin.origin_connection_id
      from plugin_registry_plugins plugin where apps.id = plugin.id and plugin.origin_connection_id is not null;

    create or replace function registry_app_identity(app apps) returns void language sql as $$
      insert into plugin_registry_ids (kind, legacy_id, plugin_id) values ('app', app.id, app.id)
        on conflict (kind, legacy_id) do nothing;
      insert into plugin_registry_plugins
        (id, owner_id, name, source, thread_id, run_id, creation_key, origin_connection_id,
         latest_version, active_version_base, deleting, created_at, updated_at)
      values
        (app.id, app.owner_id, app.name, '{"kind":"app"}',
         (select id from threads where id = app.thread_id), (select id from runs where id = app.run_id),
         app.creation_key, (select id from agent_connections where id = app.origin_connection_id),
         app.latest_version, app.active_version_base,
         app.deleting, app.created_at, app.updated_at)
      on conflict (id) do update set
        owner_id = excluded.owner_id, name = excluded.name, thread_id = excluded.thread_id,
        run_id = excluded.run_id, creation_key = excluded.creation_key, latest_version = excluded.latest_version,
        active_version_base = excluded.active_version_base, deleting = excluded.deleting, updated_at = excluded.updated_at
      where (plugin_registry_plugins.owner_id, plugin_registry_plugins.name, plugin_registry_plugins.thread_id,
          plugin_registry_plugins.run_id, plugin_registry_plugins.creation_key, plugin_registry_plugins.latest_version,
          plugin_registry_plugins.active_version_base, plugin_registry_plugins.deleting, plugin_registry_plugins.updated_at)
        is distinct from (excluded.owner_id, excluded.name, excluded.thread_id, excluded.run_id,
          excluded.creation_key, excluded.latest_version, excluded.active_version_base, excluded.deleting, excluded.updated_at)
    $$;

create or replace function registry_app_version(item app_versions) returns void language sql as $$
  insert into plugin_registry_versions
    (plugin_id, version, pages, server, page_source, created_by_run, publish_caller_key,
     publish_key, pruned_at, created_at)
  values
    (item.app_id, item.version, case
      when item.bundle is not null then jsonb_build_object('bundle', item.bundle, 'sizeBytes', item.size_bytes)
      when item.sha256 is not null then jsonb_build_object('sha256', item.sha256, 'sizeBytes', item.size_bytes)
    end, case when item.server is not null then
      jsonb_build_object('kind','http','source',case when item.server ? 'snapshotDigest'
        then 'package' else 'in-place' end,'page',item.server->'page' is distinct from 'false'::jsonb,'spec',item.server)
    end, case when item.server->>'pageSource' = 'pages'
      and (item.bundle is not null or item.sha256 is not null) then 'pages'
      when item.server is not null and item.server->'page' is distinct from 'false'::jsonb then 'server'
      when item.bundle is not null or item.sha256 is not null then 'pages' end,
    (select id from runs where id = item.created_by_run), case when item.created_by_run is not null
      then jsonb_build_array('app', item.created_by_run)::text end, item.publish_key,
    coalesce(item.pruned_at, case when item.server is null and item.bundle is null
      and item.sha256 is null then item.created_at end), item.created_at)
  on conflict (plugin_id, version) do update set pages = excluded.pages, server = excluded.server,
    page_source = excluded.page_source, created_by_run = excluded.created_by_run, pruned_at = excluded.pruned_at
  where (plugin_registry_versions.pages, plugin_registry_versions.server, plugin_registry_versions.page_source,
      plugin_registry_versions.created_by_run, plugin_registry_versions.pruned_at) is distinct from
    (excluded.pages, excluded.server, excluded.page_source, excluded.created_by_run, excluded.pruned_at)
$$;

    -- Engine activation can enqueue these public mirrors from its private search path.
    alter function mirror_registry_local_source() set search_path = public, pg_catalog;
    alter function mirror_registry_app() set search_path = public, pg_catalog;
    alter function opensteer_flush_integration_authority() set search_path = public, pg_catalog;

    create function registry_recheck_runner_placement() returns trigger language plpgsql as $$
    declare
      runner_key text;
      device_key text;
      plugin_key text;
    begin
      if tg_table_name = 'runners' then
        runner_key := new.id;
      elsif tg_table_name = 'devices' then
        device_key := new.id;
      else
        if old.role <> 'self' then return null; end if;
        runner_key := old.runner_id;
      end if;

      -- Retirement changes the durable desired state for this generation. A later explicit
      -- Start or Place advances the generation, even if the original computer returned.
      for plugin_key in
        select placement.plugin_id from plugin_servers placement
        join plugin_registry_ids mapping on mapping.plugin_id = placement.plugin_id
        join plugin_registry_plugins plugin on plugin.id = placement.plugin_id
        where mapping.kind = 'local-server' and not placement.retired
          and (placement.computer_id = runner_key or (device_key is not null and exists (
            select 1 from device_drivers driver where driver.runner_id = placement.computer_id
              and driver.device_id = device_key and driver.role = 'self')))
          and not exists (
            select 1 from runners runner join device_drivers driver on driver.runner_id = runner.id
            join devices device on device.id = driver.device_id
            where runner.id = placement.computer_id and runner.revoked_at is null and driver.role = 'self'
              and driver.detached_at is null and device.removed_at is null
              and (device.owner_kind = 'deployment' or device.owner_user_id = plugin.owner_id)
          )
        order by placement.plugin_id for no key update of placement
      loop
        update plugin_servers set desired_state = 'stopped', retired = true where plugin_id = plugin_key;
      end loop;
      return null;
    end $$;
    create constraint trigger registry_recheck_runner_placement after update of revoked_at on runners
      deferrable initially deferred for each row execute function registry_recheck_runner_placement();
    create constraint trigger registry_recheck_runner_placement after update of removed_at, owner_kind, owner_user_id on devices
      deferrable initially deferred for each row execute function registry_recheck_runner_placement();
    create constraint trigger registry_recheck_runner_placement after delete or update of detached_at, runner_id, role, device_id on device_drivers
      deferrable initially deferred for each row execute function registry_recheck_runner_placement();

    create table plugin_server_components (
      plugin_id text primary key,
      owner_id text not null references users(id) on delete cascade,
      parent_plugin_id text unique references plugin_registry_plugins(id) on delete cascade,
      backend_id text not null,
      kind text not null check (kind in ('app', 'local-server')),
      pending_key text,
      restore_version integer
    );
    create index plugin_server_components_owner on plugin_server_components(owner_id);
    create unique index plugin_server_components_pending on plugin_server_components(owner_id, pending_key)
      where pending_key is not null;
    alter table plugin_registry_versions add column server_component_id text
      references plugin_server_components(plugin_id) deferrable initially deferred;
    alter table plugin_registry_versions add column server_component_version integer;
    alter table plugin_registry_versions add column server_component_tool_names text[];
    create index plugin_registry_versions_server_component on plugin_registry_versions(server_component_id);

    -- The mirrors commit the backing and its parent version's link together.
    create function registry_link_component_move(backing text, moved_version integer)
      returns void language sql as $$
      update plugin_registry_versions target set
        server_component_version = source.version, server = source.server
      from plugin_server_components component
      join plugin_registry_plugins parent on parent.id = component.parent_plugin_id
      join plugin_registry_versions source on source.plugin_id = component.plugin_id
      where component.plugin_id = backing and component.pending_key is null
        and source.version = moved_version
        and (target.plugin_id, target.version) = (parent.id, parent.active_version)
        and target.server_component_id = component.plugin_id
        and target.server_component_version is distinct from moved_version
    $$;

    create function registry_link_app_move() returns trigger language plpgsql as $$
    begin
      perform registry_link_component_move(new.app_id, active_version)
      from plugin_registry_plugins where id = new.app_id;
      return null;
    end $$;

    create constraint trigger registry_link_app_move after update of computer_id on app_servers
      deferrable initially deferred for each row
      when (old.computer_id is distinct from new.computer_id)
      execute function registry_link_app_move();

    -- The engine activation SQL calls this after the Host has stopped the previous
    -- generation. Failing any guard rolls back the sandbox activation too.
    create function registry_activate_stopped_component(parent_key text, deployment_key text)
      returns void language plpgsql set search_path = public, pg_catalog as $$
    declare
      target record;
    begin
      if exists (select 1 from plugin_server_components
        where parent_plugin_id = parent_key and pending_key is not null)
      then raise exception 'The previous server publication is still being settled'; end if;

      select component.kind, mapping.legacy_id, placement.version as current_version,
        version.server_component_version as version, backing.server, runtime.owner_id
      into target
      from plugin_registry_version_ids deployment
      join plugin_registry_versions version using (plugin_id, version)
      join plugin_server_components component on component.plugin_id = version.server_component_id
        and component.parent_plugin_id = parent_key
      join plugin_registry_ids mapping on mapping.plugin_id = component.plugin_id
      join plugin_registry_plugins runtime on runtime.id = component.plugin_id
      left join plugin_servers placement on placement.plugin_id = component.plugin_id
      left join plugin_registry_versions backing
        on backing.plugin_id = component.plugin_id and backing.version = version.server_component_version
        and backing.pruned_at is null
      where deployment.plugin_id = parent_key and deployment.legacy_version_id = deployment_key;
      if not found then return; end if;
      if target.current_version = target.version then return; end if;
      if target.server is null then raise exception 'The retained server version is unavailable'; end if;

      if target.kind = 'app' then
        -- Snapshots can run on the current computer. A folder can't move with a rollback.
        update apps app set
          active_version = case when app.latest_version <> target.version then target.version end,
          active_version_base = case when app.latest_version <> target.version then app.latest_version end,
          updated_at = now()
        from app_servers server
        where app.id = target.legacy_id and app.owner_id = target.owner_id and not app.deleting
          and server.app_id = app.id and server.desired_state = 'stopped' and not server.launch_pending
          and (target.server->'spec' ? 'snapshotDigest'
            or target.server->'spec'->'folder'->>'computerId' = app.computer_id);
      else
        update integration_servers server set
          transport = jsonb_build_object('type', 'runner', 'runnerId', target.server->>'computerId',
            'launch', target.server->'launch'),
          runtime_version = target.version, runtime_requested = false, runtime_failed = false,
          runtime_start_key = null, runtime_owner_attempt_id = null,
          status = 'needs-attention', status_detail = 'Stopped.', tool_generation = tool_generation + 1
        where server.id = target.legacy_id and not server.runtime_requested
          and exists (
            select 1 from runners runner join device_drivers driver on driver.runner_id = runner.id
            join devices device on device.id = driver.device_id
            where runner.id = target.server->>'computerId' and runner.revoked_at is null
              and driver.role = 'self' and driver.detached_at is null and device.removed_at is null
              and (device.owner_kind = 'deployment' or device.owner_user_id = target.owner_id)
          );
      end if;
      if not found then raise exception 'The server changed before activation'; end if;
    end $$;

    create view plugin_active_server_links as
      select plugin.id as plugin_id, plugin.active_version as version,
        coalesce(version.server_component_id, plugin.id) as runtime_plugin_id,
        placement.version as runtime_version
      from plugin_registry_plugins plugin
      join plugin_registry_versions version
        on (version.plugin_id, version.version) = (plugin.id, plugin.active_version)
      join plugin_servers placement
        on placement.plugin_id = coalesce(version.server_component_id, plugin.id)
      where not plugin.deleting and version.server is not null
        and not exists (select 1 from plugin_server_components c where c.plugin_id = plugin.id)
        and placement.version = coalesce(version.server_component_version, plugin.active_version);
  `.execute(database);
}
