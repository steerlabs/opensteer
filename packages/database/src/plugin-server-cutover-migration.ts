import { sql, type Kysely } from "kysely";
import {
  mirrorRegistryLocalSourceSql,
  registryApprovedServerIntent,
  registryLocalBackfillSql,
  registryLocalPackageSql,
  registryLocalSecretSql,
  registryLocalServerSql,
  registryPackageVersionsSql,
} from "./plugin-registry-packages-migration.js";

export const pluginServerCutoverMigrationName = "0149_plugin_server_cutover";

export async function applyPluginServerCutover(database: Kysely<unknown>) {
  await sql`
    alter table app_servers alter constraint app_servers_app_id_computer_id_fkey
      deferrable initially deferred;
    alter table plugins add column origin_connection_id text
      references agent_connections(id) on delete set null
  `.execute(database);
  await sql`alter table integration_servers add column runtime_version integer`.execute(database);
  // Rebuild the legacy launch projection before taking its one cutover snapshot. On Homes
  // that already applied the registry migration, the projection can lag a device or install edit.
  await sql
    .raw(
      [
        registryPackageVersionsSql,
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
    cross join lateral jsonb_array_elements(connection."grant"->'resources') named(entry)
    where named.entry->>'kind' = 'plugin' and named.entry->'target'->>'kind' = 'local-server'
    on conflict (kind, legacy_id) do nothing;

    -- The server selector pins a receipt to server-only authority when a version also
    -- has sandbox tools. Assign tombstone IDs to selectors for removed servers.
    insert into plugin_registry_ids (kind, legacy_id, plugin_id)
    select distinct 'local-server', operation.target->'grant'->'target'->>'serverId',
      registry_local_id('server', operation.target->'grant'->'target'->>'serverId')
    from agent_operations operation
    where operation.target->'grant'->>'kind' = 'plugin'
      and operation.target->'grant'->'target'->>'kind' = 'local-server'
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
      select case when value->>'scope' <> 'selected' then value else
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
      backend text not null check (backend in ('http', 'mcp')),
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

  await sql.raw(registryLocalServerSql("and legacy.runtime_requested", true)).execute(database);
  await sql`
    create function registry_recheck_runner_placement() returns trigger language plpgsql as $$
    declare
      runner_key text;
      device_key text;
    begin
      if tg_table_name = 'runners' then
        runner_key := new.id;
      elsif tg_table_name = 'devices' then
        device_key := new.id;
      else
        if old.role <> 'self' then return null; end if;
        runner_key := old.runner_id;
      end if;

      -- A detached placement must be explicitly placed again, even if the same Runner returns.
      update integration_servers server set runtime_requested = false
      from plugin_registry_ids mapping
      join plugin_servers placement on placement.plugin_id = mapping.plugin_id
      join plugin_registry_plugins plugin on plugin.id = placement.plugin_id
      where mapping.kind = 'local-server' and mapping.legacy_id = server.id and server.runtime_requested
        and (placement.computer_id = runner_key or (device_key is not null and exists (
          select 1 from device_drivers driver where driver.runner_id = placement.computer_id
            and driver.device_id = device_key and driver.role = 'self')))
        and not exists (
          select 1 from runners runner join device_drivers driver on driver.runner_id = runner.id
          join devices device on device.id = driver.device_id
          where runner.id = placement.computer_id and runner.revoked_at is null and driver.role = 'self'
            and driver.detached_at is null and device.removed_at is null
            and (device.owner_kind = 'deployment' or device.owner_user_id = plugin.owner_id)
        );
      return null;
    end $$;
    create constraint trigger registry_recheck_runner_placement after update of revoked_at on runners
      deferrable initially deferred for each row execute function registry_recheck_runner_placement();
    create constraint trigger registry_recheck_runner_placement after update of removed_at, owner_kind, owner_user_id on devices
      deferrable initially deferred for each row execute function registry_recheck_runner_placement();
    create constraint trigger registry_recheck_runner_placement after delete or update of detached_at, runner_id, role, device_id on device_drivers
      deferrable initially deferred for each row execute function registry_recheck_runner_placement();
  `.execute(database);
}
