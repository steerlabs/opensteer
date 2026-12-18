import { sql, type Kysely } from "kysely";
export const pluginInstallationsMigrationName = "0222_plugin_installations_contract";

export async function applyPluginInstallations(database: Kysely<unknown>) {
  // The first installation keeps the plugin ID. Existing attempts (resource_id), provider
  // aliases, sealed records and saved operations therefore need no translation.
  await sql
    .raw(
      `
create function opensteer_default_installation() returns trigger language plpgsql as $$
begin
  new.installation_id := coalesce(new.installation_id, new.plugin_id);
  return new;
end $$;
`,
    )
    .execute(database);
  for (const table of [
    "plugin_servers",
    "plugin_server_tools",
    "plugin_server_tool_definitions",
    "plugin_server_secrets",
  ]) {
    await sql
      .raw(
        `
      alter table ${table} add column installation_id text;
      update ${table} set installation_id = plugin_id;
      alter table ${table} alter column installation_id set not null;
      create trigger default_installation before insert on ${table}
        for each row execute function opensteer_default_installation();
    `,
      )
      .execute(database);
  }
  await sql
    .raw(
      `
alter table plugin_servers drop constraint plugin_servers_pkey,
  add primary key (installation_id), add unique (plugin_id, computer_id),
  add column access_rule text check(access_rule in ('allow','ask','refuse')),
  add column access_level text check(access_level in ('read','read-write')),
  add column access_tools text[];
alter table plugin_server_tool_definitions drop constraint plugin_server_tool_definitions_pkey,
  add primary key (installation_id,version,generation);
alter table plugin_server_secrets drop constraint plugin_server_secrets_pkey,
  add primary key (installation_id,computer_id,sealed_record_id);
drop index plugin_server_tools_active_name;
create unique index plugin_server_tools_active_name on plugin_server_tools(installation_id,version,generation,name) where status='active';
create or replace function opensteer_flush_plugin_placement_checks() returns void
language plpgsql set search_path = public, pg_catalog as $$
begin
  if current_setting('opensteer.plugin_placement_check', true) is distinct from 'pending' then
    return;
  end if;
  perform set_config('opensteer.plugin_placement_check', 'flushing', true);
  with locked as materialized (
    select placement.installation_id, affected.retire_active, affected.fence_stage
    from plugin_servers placement join plugins plugin on plugin.id = placement.plugin_id
    cross join lateral (
      select bool_or(target.kind = 'active') as retire_active,
        bool_or(target.kind = 'staged') as fence_stage
      from (values ('active', case when not placement.retired then placement.computer_id end),
        ('staged', case when not coalesce((placement.staged->>'fenced')::boolean, false)
          then placement.staged->>'computerId' end)) target(kind, computer_id)
      where target.computer_id is not null and not exists (
        select 1 from runners runner join device_drivers driver on driver.runner_id = runner.id
        join devices device on device.id = driver.device_id
        where runner.id = target.computer_id and runner.revoked_at is null and driver.role = 'self'
          and driver.detached_at is null and device.removed_at is null
          and (device.owner_kind = 'deployment' or device.owner_user_id = plugin.owner_id)
      )
    ) affected
    where affected.retire_active or affected.fence_stage
    order by placement.plugin_id, placement.installation_id for no key update of placement
  )
  update plugin_servers placement set
    desired_state = case when locked.retire_active then 'stopped' else placement.desired_state end,
    retired = placement.retired or coalesce(locked.retire_active, false),
    staged = case when locked.fence_stage then placement.staged || '{"fenced":true}'::jsonb
      else placement.staged end
  from locked where placement.installation_id = locked.installation_id;
  perform set_config('opensteer.plugin_placement_check', '', true);
end $$;
`,
    )
    .execute(database);
}
