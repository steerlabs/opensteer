import { sql, type Kysely } from "kysely";

export const pluginPartsContractMigrationName = "0191_plugin_parts_contract";

/** Run in the migrator transaction after `0190_plugin_access_off_or_all` has converted plugin access to All or Off. */
export async function applyPluginPartsContract(database: Kysely<unknown>): Promise<void> {
  await sql.raw(gate).execute(database);
  await sql.raw(upgrade).execute(database);
}

const gate = `
do $$
begin
  if exists (
    select 1 from plugins plugin
    join plugin_server_attempts attempt on
      attempt.resource_id = plugin.id
      or attempt.transport_resource_id = plugin.id
      or attempt.resource_id = plugin.source->'serverPreparation'->>'backendId'
      or attempt.transport_resource_id = plugin.source->'serverPreparation'->>'backendId'
    where plugin.source ? 'serverPreparation' and attempt.terminal_evidence_at is null
  ) then raise exception 'Plugin parts: staging plugin has an open server attempt'; end if;

  if exists (
    select 1 from plugin_versions
    where server is not null and (server->>'kind' is null or server->>'kind' not in ('http', 'stdio', 'attach'))
  ) then raise exception 'Plugin parts: unknown server kind'; end if;

  if exists (
    select 1 from plugin_versions
    where server->>'kind' in ('stdio', 'attach') and nullif(btrim(server->>'backendServerId'), '') is null
  ) then raise exception 'Plugin parts: launch or attach version has no backend server ID'; end if;

  if exists (
    select 1 from plugin_servers placement where placement.runtime_owner_attempt_id is not null
    and not exists (select 1 from plugin_server_attempts attempt where attempt.id = placement.runtime_owner_attempt_id)
  ) then raise exception 'Plugin parts: placement owns a missing server attempt'; end if;

  if exists (
    select 1 from plugin_server_secrets secret
    where secret.sealed_record_id <> secret.plugin_id and not exists (
      select 1 from plugin_versions version where version.plugin_id = secret.plugin_id
        and version.server->>'backendServerId' = secret.sealed_record_id
    )
  ) then raise exception 'Plugin parts: server secret has an unknown sealing ID'; end if;

  if exists (
    select 1 from plugins plugin where plugin.source ? 'serverPreparation' and (
      exists (select 1 from plugin_agent_settings setting where setting.plugin_id = plugin.id)
      or exists (select 1 from plugin_owner_settings setting
        where setting.target->>'kind' = 'plugin' and setting.target->>'pluginId' = plugin.id)
      or exists (select 1 from agent_connections connection where connection.plugin_id = plugin.id)
      or exists (
        select 1 from agent_connections connection
        cross join lateral jsonb_array_elements(case when jsonb_typeof(connection."grant"->'resources') = 'array'
          then connection."grant"->'resources' else '[]'::jsonb end) resource(entry)
        where resource.entry->>'kind' = 'plugin' and resource.entry->'target'->>'kind' = 'installed'
          and resource.entry->'target'->>'pluginId' = plugin.id
      )
      or exists (select 1 from personal_tabs tab where tab.plugin_id = plugin.id)
      or exists (select 1 from transcript_items item where item.plugin_id = plugin.id)
    )
  ) then raise exception 'Plugin parts: a setting, grant, tab or transcript references a staging plugin'; end if;
end
$$;
`;

const upgrade = `
-- The release-era version foreign keys are deferred. Drain their events as changes
-- happen so the table can be altered again in the same migration transaction.
set constraints all immediate;

drop trigger plugin_servers_authority_update on plugin_servers;

-- In a composite, 0189_plugin_final_cutover_contract already translated the placement's version from the old server ID
-- to the parent plugin. The old runtime version only fills a placement with no version.
with legacy as (
  select placement.plugin_id, coalesce(placement.version, old_version.version) as version,
    placement.runtime_requested, placement.runtime_failed, placement.runtime_start_key,
    placement.status, exists (
      select 1 from plugin_server_attempts attempt
      where attempt.id = placement.runtime_owner_attempt_id and attempt.terminal_evidence_at is null
    ) as open_attempt
  from plugin_servers placement
  join plugins plugin on plugin.id = placement.plugin_id
  left join plugin_versions old_version on
    (old_version.plugin_id, old_version.version) = (placement.plugin_id, placement.runtime_version)
      and old_version.server->>'kind' in ('stdio', 'attach')
  join plugin_versions version on (version.plugin_id, version.version) =
    (placement.plugin_id, coalesce(placement.version, old_version.version, plugin.active_version))
  where version.server->>'kind' in ('stdio', 'attach')
)
update plugin_servers placement set
  version = legacy.version,
  desired_state = case when legacy.runtime_requested and not placement.retired
    and legacy.status <> 'disabled' and (legacy.runtime_start_key is null or legacy.open_attempt)
    then 'running' else 'stopped' end,
  launch_pending = legacy.runtime_start_key is not null and legacy.open_attempt,
  last_error = coalesce(placement.last_error, case
    when legacy.runtime_start_key is not null and not legacy.open_attempt then 'The previous server start is unconfirmed.'
    when legacy.runtime_failed then 'The previous server start failed.'
    when legacy.status = 'needs-attention' then 'The server needs attention.' end)
from legacy where legacy.plugin_id = placement.plugin_id;

-- A staging identity was only a place to assemble a server, and the gate proved it has no live
-- attempt or user reference. Its eventual parent already owns the published versions and data.
delete from plugins where source ? 'serverPreparation';

alter table plugin_versions drop constraint plugin_versions_check1,
  add column publish_receipt jsonb;

update plugin_versions set server = (server - 'backendServerId' - 'installationId' - 'computerId' - 'kind' - 'source' - 'page')
  || jsonb_build_object('kind', case server->>'kind'
    when 'http' then 'start' when 'stdio' then 'launch' else 'attach' end)
  || case when server ? 'backendServerId'
    then jsonb_build_object('transportId', server->>'backendServerId') else '{}'::jsonb end
  where server is not null;

alter table plugin_versions
  add constraint plugin_versions_server_kind check (server is null or
    coalesce(server->>'kind' in ('start', 'launch', 'attach'), false)),
  add constraint plugin_versions_page_source check (case page_source
    when 'sandbox' then coalesce(sandbox->'hasPage' = 'true'::jsonb, false)
    when 'pages' then pages is not null
    when 'server' then coalesce(server->>'kind' = 'start' and
      (server->'spec'->>'page') is distinct from 'false', false)
    else true end);

update plugins plugin set source = (source - 'kind' - 'serverPreparation' - 'installation' - 'computerId')
  || jsonb_build_object('origin', case coalesce(source->>'origin', source->>'kind')
    when 'catalog' then 'catalog'
    when 'import' then 'import'
    when 'package' then 'package'
    when 'engine' then case when exists (
      select 1 from plugin_agent_settings setting
      where setting.plugin_id = plugin.id and setting.owner_user_id = plugin.owner_id and setting.author = 'catalog'
    ) then 'catalog' else 'files' end
    else 'files' end);

-- A package switch used the package ID for every retained installation of that package.
-- Carry it to each canonical plugin. If both keys exist, keep the narrower switch.
with mapped as (
  select distinct setting.owner_user_id, setting.target_key, plugin.id
  from plugin_owner_settings setting
  join plugins plugin on plugin.owner_id = setting.owner_user_id
    and plugin.source->>'packageId' = setting.target->>'pluginId'
  where setting.target->>'kind' = 'plugin'
    and not exists (
      select 1 from plugins canonical where canonical.owner_id = setting.owner_user_id
        and canonical.id = setting.target->>'pluginId'
    )
    and exists (
      select 1 from plugin_versions version where version.plugin_id = plugin.id
        and version.package_manifest is not null
    )
), old_keys as (
  select distinct owner_user_id, target_key from mapped
), previous as (
  delete from plugin_owner_settings setting using old_keys
  where (setting.owner_user_id, setting.target_key) = (old_keys.owner_user_id, old_keys.target_key)
  returning setting.*
)
insert into plugin_owner_settings (owner_user_id, target_key, target, enabled, revision)
select previous.owner_user_id, '["plugin",' || to_json(mapped.id)::text || ']',
  jsonb_set(previous.target, '{pluginId}', to_jsonb(mapped.id)),
  previous.enabled, previous.revision
from previous join mapped using (owner_user_id, target_key)
order by previous.owner_user_id, mapped.id
on conflict (owner_user_id, target_key) do update set
  enabled = plugin_owner_settings.enabled and excluded.enabled,
  revision = greatest(plugin_owner_settings.revision, excluded.revision);

-- Existing author maps use engine deployment IDs. Keep the old entries alongside catalogue
-- version numbers so activating a retained version restores the author it had when published.
with author_map as (
  select setting.owner_user_id, setting.plugin_id,
    jsonb_object_agg(version.version::text, setting.version_authors->(version.sandbox->>'deploymentId')) as authors
  from plugin_agent_settings setting join plugin_versions version on version.plugin_id = setting.plugin_id
  where setting.version_authors ? (version.sandbox->>'deploymentId')
  group by setting.owner_user_id, setting.plugin_id
)
update plugin_agent_settings setting set version_authors = setting.version_authors || author_map.authors
  from author_map where (author_map.owner_user_id, author_map.plugin_id) = (setting.owner_user_id, setting.plugin_id);

alter table plugin_servers
  add column generation_floor bigint not null default 0 check (generation_floor >= 0),
  add column staged jsonb;
update plugin_servers placement set generation_floor = greatest(placement.generation, (
  select max(attempt.generation) from plugin_server_attempts attempt where attempt.resource_id = placement.plugin_id
    and attempt.backend <> 'hosted'
));

alter table plugin_servers drop column runtime_requested, drop column runtime_failed,
  drop column runtime_version, drop column runtime_start_key, drop column runtime_owner_attempt_id,
  drop column approved_launch_digest, drop column status;

alter table plugin_server_attempts drop constraint plugin_server_attempts_shape,
  add constraint plugin_server_attempts_shape check (case when backend = 'hosted' then
      num_nulls(runner_id, runner_boot_id, runner_connection_id) = 3
      and source_digest ~ '^[0-9a-f]{64}$'
      and (connection_id is null) = (admitted_grant_revision is null)
      and (connection_id is null) = (admitted_access_mode is null)
      and (outcome is null or terminal_evidence_at is not null)
    else num_nonnulls(runner_id, runner_boot_id, runner_connection_id) = 3
      and (connection_id is null) = (admitted_grant_revision is null)
      and (connection_id is null) = (admitted_access_mode is null)
      and source_digest is null and outcome is null end);

drop index plugins_inventory;
create index plugins_inventory on plugins(owner_id, lower(name), id)
  where not deleting and active_version is not null;
create index plugin_server_attempts_open_plugin on plugin_server_attempts (resource_id, generation)
  where terminal_evidence_at is null and backend <> 'hosted';
-- A server part's provider ID names its transport, or its plugin when it has none.
create index plugin_versions_server_provider
  on plugin_versions (coalesce(server->>'transportId', plugin_id)) where server is not null;

create trigger plugin_servers_authority_update
  after update of generation, desired_state, retired, computer_id, version on plugin_servers
  for each statement when (current_setting('opensteer.plugin_placement_check', true) is distinct from 'flushing')
  execute function opensteer_bump_all_integration_authority();

-- Queue placement checks with the existing authority flush. One ordered update fences
-- all invalid placements before the flush locks any authority generation rows.
drop trigger plugin_recheck_runner_placement on runners;
drop trigger plugin_recheck_runner_placement on devices;
drop trigger plugin_recheck_runner_placement on device_drivers;
drop function plugin_recheck_runner_placement();

create function opensteer_queue_plugin_placement_check() returns trigger
language plpgsql set search_path = public, pg_catalog as $$
begin
  if tg_table_name = 'device_drivers' then
    if old.role <> 'self' then return null; end if;
  end if;
  if current_setting('opensteer.plugin_placement_check', true) = 'pending' then return null; end if;
  perform set_config('opensteer.plugin_placement_check', 'pending', true);
  insert into integration_authority_pending(transaction_id, owner_user_id)
    select pg_current_xact_id(), id from users on conflict do nothing;
  return null;
end $$;
create trigger plugin_placement_check after update of revoked_at on runners
  for each row when (old.revoked_at is distinct from new.revoked_at)
  execute function opensteer_queue_plugin_placement_check();
create trigger plugin_placement_check after update of removed_at, owner_kind, owner_user_id on devices
  for each row when ((old.removed_at, old.owner_kind, old.owner_user_id) is distinct from
    (new.removed_at, new.owner_kind, new.owner_user_id))
  execute function opensteer_queue_plugin_placement_check();
create trigger plugin_placement_check after delete or update of detached_at, runner_id, role, device_id on device_drivers
  for each row execute function opensteer_queue_plugin_placement_check();

create function opensteer_flush_plugin_placement_checks() returns void
language plpgsql set search_path = public, pg_catalog as $$
begin
  if current_setting('opensteer.plugin_placement_check', true) is distinct from 'pending' then
    return;
  end if;
  perform set_config('opensteer.plugin_placement_check', 'flushing', true);
  with locked as materialized (
    select placement.plugin_id, affected.retire_active, affected.fence_stage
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
    order by placement.plugin_id for no key update of placement
  )
  update plugin_servers placement set
    desired_state = case when locked.retire_active then 'stopped' else placement.desired_state end,
    retired = placement.retired or coalesce(locked.retire_active, false),
    staged = case when locked.fence_stage then placement.staged || '{"fenced":true}'::jsonb
      else placement.staged end
  from locked where placement.plugin_id = locked.plugin_id;
  perform set_config('opensteer.plugin_placement_check', '', true);
end $$;

create or replace function opensteer_flush_integration_authority() returns trigger
language plpgsql set search_path = public, pg_catalog as $$
declare authority_owner_id text;
begin
  perform opensteer_flush_plugin_placement_checks();
  for authority_owner_id in
    select owner_user_id from integration_authority_pending
    where transaction_id = pg_current_xact_id() order by owner_user_id loop
    insert into integration_authority_generations(owner_user_id, generation, updated_at)
      select authority_owner_id, 1, now() where exists(select 1 from users where id = authority_owner_id)
      on conflict(owner_user_id) do update
      set generation = integration_authority_generations.generation + 1, updated_at = excluded.updated_at;
  end loop;
  delete from integration_authority_pending where transaction_id = pg_current_xact_id();
  return null;
end $$;

-- 0189_plugin_final_cutover_contract moved every plugin's servers out of integration_installations and deleted the installation
-- with them. A package with no server (skills only) kept its row, which nothing reads.
delete from integration_installations installation
where installation.source_kind = 'plugin'
  and not exists (select 1 from integration_servers server where server.installation_id = installation.id)
  and not exists (select 1 from integration_grants held where held.installation_id = installation.id)
  and not exists (
    select 1 from integration_request_details detail where detail.installation_id = installation.id);
`;
