import { sql, type Kysely } from "kysely";
import { registryLocalServerSql } from "./plugin-registry-packages-migration.js";

export async function applyPluginServerLifecycle(db: Kysely<unknown>) {
  await sql.raw(registryLocalServerSql("and legacy.runtime_requested", true)).execute(db);
  await sql`
    create or replace function registry_recheck_runner_placement() returns trigger language plpgsql as $$
    declare
      runner_key text;
      device_key text;
      server_keys text[];
      server_key text;
    begin
      if tg_table_name = 'runners' then
        runner_key := new.id;
      elsif tg_table_name = 'devices' then
        device_key := new.id;
      else
        if old.role <> 'self' then return null; end if;
        runner_key := old.runner_id;
      end if;

      select array_agg(server.id order by mapping.plugin_id) into server_keys
      from integration_servers server
      join plugin_registry_ids mapping on mapping.legacy_id = server.id and mapping.kind = 'local-server'
      join plugin_servers placement on placement.plugin_id = mapping.plugin_id
      join plugin_registry_plugins plugin on plugin.id = placement.plugin_id
      where server.runtime_requested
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
      if server_keys is null then return null; end if;
      -- Legacy row locks and the deferred registry writes each have their own key order.
      perform id from integration_servers where id = any(server_keys) order by id for no key update;
      foreach server_key in array server_keys loop
        update integration_servers set runtime_requested = false
          where id = server_key and runtime_requested;
      end loop;
      return null;
    end $$;

    alter table apps add column origin_connection_id text;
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
         app.creation_key, app.origin_connection_id, app.latest_version, app.active_version_base,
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
  `.execute(db);
}

export async function applyPluginPlacementRetirement(db: Kysely<unknown>) {
  await sql.raw(registryLocalServerSql("and legacy.runtime_requested", true, true)).execute(db);
  await sql`
    create or replace function registry_recheck_runner_placement() returns trigger language plpgsql as $$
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
        where mapping.kind = 'local-server' and placement.desired_state = 'running'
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
        update plugin_servers set desired_state = 'stopped' where plugin_id = plugin_key;
      end loop;
      return null;
    end $$;
  `.execute(db);
}
