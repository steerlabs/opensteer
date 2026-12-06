import { sql, type Kysely } from "kysely";

export const pluginFinalCutoverMigrationName = "0153_plugin_final_cutover_contract";

export async function applyPluginFinalCutover(database: Kysely<unknown>) {
  // Older Hosts could still write a server selector after 0150. Move the known selections
  // before the gate checks for any target that could not be carried forward.
  await sql.raw(canonicalizeOperationTargets).execute(database);
  await sql.raw(dropGate).execute(database);
  await sql.raw(carryForward).execute(database);
}

const canonicalizeOperationTargets = `
with carried as (
  update agent_operations operation set target =
    jsonb_set(operation.target, '{grant,target}', jsonb_build_object(
      'kind', 'installed', 'pluginId', coalesce(component.parent_plugin_id, mapping.plugin_id))) ||
    jsonb_build_object('serverId', case when mapping.kind = 'app'
      then coalesce(component.parent_plugin_id, mapping.plugin_id) else mapping.legacy_id end)
  from plugin_registry_ids mapping
  left join plugin_server_components component on component.plugin_id = mapping.plugin_id
  where mapping.kind in ('app', 'local-server')
    and operation.target->'grant'->'target'->>'kind' = 'local-server'
    and operation.target->'grant'->'target'->>'serverId' = mapping.legacy_id
  returning operation.id, operation.target
)
update requests request set agent_operation = jsonb_set(request.agent_operation, '{target}', carried.target)
from carried where request.agent_operation->>'operationId' = carried.id;
`;

const dropGate = `
do $$
begin
  if to_regclass('public.app_hosted_deployments') is not null
    or to_regclass('public.app_hosted_cleanup_queue') is not null then
    raise exception 'Plugin cutover: hosted migration is missing';
  end if;

  if exists (
    select 1 from apps app
    left join plugin_registry_plugins plugin on plugin.id = app.id
    left join app_versions active on active.app_id = app.id and active.version =
      case when app.active_version_base = app.latest_version
        then coalesce(app.active_version, app.latest_version) else app.latest_version end
    where plugin.id is null
      or (plugin.owner_id, plugin.name, plugin.deleting, plugin.latest_version, plugin.active_version)
         is distinct from (app.owner_id, app.name, app.deleting, app.latest_version, active.version)
  ) then raise exception 'Plugin cutover: app identity or active version differs'; end if;

  if exists (
    select 1 from app_versions v
    left join plugin_registry_versions item on (item.plugin_id, item.version) = (v.app_id, v.version)
    where item.plugin_id is null
      or (v.pruned_at is null and num_nonnulls(v.sha256, v.bundle, v.server) = 0)
      or (item.pruned_at, item.pages, item.server->'spec', item.publish_key)
      is distinct from (
        v.pruned_at,
        case when v.bundle is not null then jsonb_build_object('bundle', v.bundle, 'sizeBytes', v.size_bytes)
          when v.sha256 is not null then jsonb_build_object('sha256', v.sha256, 'sizeBytes', v.size_bytes) end,
        v.server, v.publish_key)
  ) then raise exception 'Plugin cutover: app version payload or receipt differs'; end if;

  if exists (
    select 1 from plugin_registry_plugins plugin
    left join plugin_registry_versions v on (v.plugin_id, v.version) = (plugin.id, plugin.active_version)
    where plugin.active_version is not null and (v.plugin_id is null or v.pruned_at is not null)
  ) then raise exception 'Plugin cutover: active version is missing or pruned'; end if;

  if exists (
    select 1 from app_servers server
    left join plugin_servers placement on placement.plugin_id = server.app_id
    where placement.plugin_id is null or
      (server.computer_id, server.port, server.desired_state, server.generation, server.last_error)
      is distinct from
      (placement.computer_id, placement.port, placement.desired_state, placement.generation, placement.last_error)
  ) then raise exception 'Plugin cutover: app server placement differs'; end if;

  if exists (
    select 1 from app_access access
    full join (select canonical.* from plugin_access canonical join apps app on app.id = canonical.plugin_id) held
      on held.id = access.id
    where (access.app_id, access.kind, access.granted_by, access.created_at, access.expires_at,
      access.revoked_at, access.last_used_at, access.external_link) is distinct from
      (held.plugin_id, held.kind, held.granted_by, held.created_at, held.expires_at,
      held.revoked_at, held.last_used_at, held.external_link)
  ) then raise exception 'Plugin cutover: app access differs'; end if;

  if exists (
    select 1 from app_kv app
    left join plugin_kv plugin on (plugin.plugin_id, plugin.key) = (app.app_id, app.key)
    where plugin.plugin_id is null or app.updated_at > plugin.updated_at
      or (app.updated_at = plugin.updated_at and (app.value, app.size_bytes)
        is distinct from (plugin.value, plugin.size_bytes))
  ) then raise exception 'Plugin cutover: plugin KV is missing app data'; end if;

  if exists (
    select 1 from plugins package
    left join plugin_versions v on v.id = package.current_version_id and v.plugin_id = package.id
    where (package.current_version_id is not null and v.id is null) or not exists (
      select 1 from plugin_registry_ids mapping
      join plugin_registry_plugins plugin on plugin.id = mapping.plugin_id
      left join plugin_registry_versions item on (item.plugin_id, item.version) = (plugin.id, plugin.active_version)
      where mapping.package_id = package.id
        and (package.current_version_id is null or item.package_digest = v.digest)
    )
  ) or exists (
    select 1 from plugin_versions v
    where not exists (
      select 1 from plugin_registry_ids mapping
      join plugin_registry_versions item on item.plugin_id = mapping.plugin_id
      where mapping.package_id = v.plugin_id and item.package_digest = v.digest
        and (item.package_format, item.package_manifest) is not distinct from (v.package_format, v.manifest)
    )
  ) then raise exception 'Plugin cutover: package or package version differs'; end if;

  if exists (
    select 1 from integration_servers server
    left join plugin_registry_ids mapping on mapping.kind = 'local-server' and mapping.legacy_id = server.id
    left join plugin_registry_plugins plugin on plugin.id = mapping.plugin_id
    left join plugin_registry_versions item on (item.plugin_id, item.version) = (plugin.id, plugin.active_version)
    left join plugin_servers placement on placement.plugin_id = plugin.id
    where server.transport->>'type' = 'runner'
      and (plugin.id is null or item.server->>'backendServerId' is distinct from server.id
        or (placement.computer_id, placement.generation) is distinct from
          (server.transport->>'runnerId', server.tool_generation))
  ) then raise exception 'Plugin cutover: Runner server differs'; end if;

  if exists (
    select 1 from integration_server_secrets secret
    left join plugin_registry_ids mapping on mapping.kind = 'local-server' and mapping.legacy_id = secret.server_id
    left join plugin_server_secrets held on (held.plugin_id, held.computer_id) = (mapping.plugin_id, secret.runner_id)
    where (held.sealed_record_id, held.encrypted_payload) is distinct from (secret.server_id, secret.encrypted_payload)
  ) then raise exception 'Plugin cutover: Runner secret or authenticated record ID differs'; end if;

  if exists (
    select 1 from integration_tools tool
    join integration_servers server on server.id = tool.server_id and server.transport->>'type' = 'runner'
    left join plugin_registry_ids mapping on mapping.kind = 'local-server' and mapping.legacy_id = server.id
    left join plugin_server_tools held on held.id = tool.id
    where tool.connection_id is null and (
      held.plugin_id is distinct from mapping.plugin_id
      or (held.name, held.title, held.description, held.input_schema, held.output_schema, held.annotations,
        held.schema_digest, held.definition_names, held.target, held.status)
      is distinct from (tool.name, tool.title, tool.description, tool.input_schema, tool.output_schema,
        tool.annotations, tool.schema_digest, tool.definition_names, tool.target, tool.status))
  ) then raise exception 'Plugin cutover: Runner tool catalogue differs'; end if;

  if exists (
    select 1 from integration_tool_definitions definition
    join integration_servers server on server.id = definition.server_id and server.transport->>'type' = 'runner'
    left join plugin_registry_ids mapping on mapping.kind = 'local-server' and mapping.legacy_id = server.id
    left join plugin_registry_plugins plugin on plugin.id = mapping.plugin_id
    left join plugin_server_tool_definitions held on (held.plugin_id, held.version, held.generation) =
      (mapping.plugin_id, plugin.active_version, server.tool_generation)
    where definition.connection_id is null and held.definitions is distinct from definition.definitions
  ) then raise exception 'Plugin cutover: Runner tool definitions differ'; end if;

  if exists (
    select 1 from plugin_server_components component
    left join plugin_registry_plugins parent on parent.id = component.parent_plugin_id
    left join plugin_registry_plugins backing on backing.id = component.plugin_id
    where component.pending_key is not null or component.restore_version is not null
      or parent.id is null or backing.id is null or parent.owner_id <> backing.owner_id
      or component.owner_id <> parent.owner_id
      or exists (select 1 from plugin_servers placement where placement.plugin_id = component.plugin_id
        and placement.desired_state = 'running' and not exists (
          select 1 from plugin_registry_versions active where active.plugin_id = parent.id
            and active.version = parent.active_version and active.server_component_id = component.plugin_id))
      or exists (select 1 from plugin_servers placement where placement.plugin_id = parent.id)
      or exists (select 1 from plugin_server_secrets secret where secret.plugin_id = parent.id)
      or exists (select 1 from plugin_access access where access.plugin_id = backing.id)
      or exists (select 1 from plugin_kv kv where kv.plugin_id = backing.id)
      or exists (select 1 from plugin_hosted_deployments hosted where hosted.plugin_id = backing.id)
  ) then raise exception 'Plugin cutover: component is not settled or conflicts with its parent'; end if;

  if to_regclass('plugin_engine.plugin_engine_apps') is not null then
    if exists (
      select 1 from plugin_engine.plugin_engine_apps app
      left join plugin_registry_plugins plugin on plugin.id = app.id
      left join plugin_registry_versions item on (item.plugin_id, item.version) = (plugin.id, plugin.active_version)
      where app.owner = 'personal' and (plugin.id is null or plugin.name is distinct from app.name
        or item.sandbox->>'deploymentId' is distinct from app.active_deployment)
    ) or exists (
      select 1 from plugin_engine.plugin_engine_deployments deploy
      join plugin_engine.plugin_engine_apps app on app.code = deploy.code and app.owner = deploy.owner
      where app.owner = 'personal' and not exists (
        select 1 from plugin_registry_versions item
        where item.plugin_id = app.id and item.sandbox->>'deploymentId' = deploy.id)
    ) then raise exception 'Plugin cutover: engine catalogue differs'; end if;
  end if;

  if exists (
    select 1 from agent_connections connection
    cross join lateral jsonb_array_elements(case when jsonb_typeof(connection."grant"->'resources') = 'array'
      then connection."grant"->'resources' else '[]'::jsonb end) named(entry)
    where named.entry->>'kind' = 'plugin' and (named.entry->'target'->>'kind' = 'local-server'
      or exists (
        select 1 from plugin_registry_ids mapping
        where mapping.legacy_id <> mapping.plugin_id and mapping.legacy_id = named.entry->'target'->>'pluginId'))
  ) or exists (
    select 1 from agent_operations operation
    where operation.target->'grant'->'target'->>'kind' = 'local-server'
      or exists (
        select 1 from plugin_registry_ids mapping where mapping.legacy_id <> mapping.plugin_id
          and mapping.legacy_id = operation.target->'grant'->'target'->>'pluginId')
  ) then raise exception 'Plugin cutover: grant or operation names a legacy plugin'; end if;

  if exists (
    select 1 from plugin_server_attempts attempt
    where attempt.terminal_evidence_at is null
      and not exists (select 1 from plugin_registry_plugins plugin where plugin.id = attempt.resource_id)
      and not exists (select 1 from plugin_registry_ids mapping
        where attempt.resource_id in (mapping.legacy_id, mapping.plugin_id))
  ) then raise exception 'Plugin cutover: open attempt has no canonical resource'; end if;

  if exists (
    with runner_servers as (
      select id, installation_id from integration_servers where transport->>'type' = 'runner'
    ), runner_installations as (
      select distinct runner.installation_id from runner_servers runner where not exists (
        select 1 from integration_servers shared where shared.installation_id = runner.installation_id
          and shared.transport->>'type' is distinct from 'runner')
    )
    select 1 from integration_connections where integration_server_id in (select id from runner_servers)
    union all select 1 from integration_grants where installation_id in (select installation_id from runner_installations)
    union all select 1 from integration_request_details where requested_server_id in (select id from runner_servers)
      or installation_id in (select installation_id from runner_installations)
  ) then raise exception 'Plugin cutover: a Runner integration still has a dependent record'; end if;

  if exists (select 1 from transcript_items item where item.app_id is not null and not exists (
    select 1 from plugin_registry_plugins plugin where plugin.id = item.app_id
      and not exists (select 1 from plugin_server_components backing where backing.plugin_id = plugin.id)
  )) then raise exception 'Plugin cutover: transcript plugin reference is missing'; end if;

  if exists (select 1 from personal_tabs tab where tab.closed_at is null and tab.app_id is not null and not exists (
    select 1 from plugin_registry_plugins plugin where plugin.id = tab.app_id
      and not exists (select 1 from plugin_server_components backing where backing.plugin_id = plugin.id)
  )) then raise exception 'Plugin cutover: open tab plugin reference is missing'; end if;

  if exists (select 1 from computer_app_setup_requests where kind = 'server')
    then raise exception 'Plugin cutover: server setup requests remain'; end if;
end $$;
`;

const carryForward = `
alter table plugin_servers
  alter column generation set default 1,
  alter column updated_at set default now(),
  add column launch_pending boolean not null default false,
  add column launch_digest text,
  add column runtime_version integer,
  add column runtime_requested boolean not null default false,
  add column runtime_failed boolean not null default false,
  add column runtime_start_key text,
  add column runtime_owner_attempt_id text,
  add column approved_launch_digest text,
  add column status text not null default 'active' check (status in ('active','disabled','needs-attention'));

update plugin_registry_plugins plugin set source = plugin.source || jsonb_build_object('computerId', app.computer_id)
  from apps app where plugin.id = app.id and not exists (select 1 from plugin_servers placement where placement.plugin_id = plugin.id);

update plugin_servers placement set launch_pending = legacy.launch_pending, launch_digest = legacy.launch_digest
  from app_servers legacy where placement.plugin_id = legacy.app_id;
update plugin_servers placement set runtime_version = legacy.runtime_version,
  runtime_requested = legacy.runtime_requested, runtime_failed = legacy.runtime_failed,
  runtime_start_key = legacy.runtime_start_key, runtime_owner_attempt_id = legacy.runtime_owner_attempt_id,
  approved_launch_digest = legacy.approved_launch_digest, status = legacy.status
  from integration_servers legacy join plugin_registry_ids mapping
    on mapping.kind = 'local-server' and mapping.legacy_id = legacy.id
  where placement.plugin_id = mapping.plugin_id;

create trigger plugin_servers_authority_generation after insert or delete on plugin_servers
  for each statement execute function opensteer_bump_all_integration_authority();
create trigger plugin_servers_authority_update after update of generation, status, computer_id on plugin_servers
  for each statement execute function opensteer_bump_all_integration_authority();
create trigger plugin_server_tools_authority_generation after insert or update or delete on plugin_server_tools
  for each statement execute function opensteer_bump_all_integration_authority();

alter table transcript_items drop constraint transcript_items_app_id_fkey;
alter table transcript_items rename column app_id to plugin_id;
alter table transcript_items add foreign key (plugin_id) references plugin_registry_plugins(id) on delete cascade;
alter index transcript_app rename to transcript_plugin;
alter index transcript_app_source rename to transcript_plugin_source;
alter table personal_tabs rename column app_id to plugin_id;
alter table personal_tabs drop constraint personal_tabs_kind_check, drop constraint personal_tabs_check;
update personal_tabs set kind = 'plugin' where kind = 'app';
alter table personal_tabs add constraint personal_tabs_kind_check
  check (kind in ('page', 'window', 'phone', 'plugin'));
alter table personal_tabs add constraint personal_tabs_check check (
  (kind = 'page' and url is not null and plugin_id is null and window_id is null and window_app is null
    and ((profile_id is null) = (profile_name is null)))
  or (kind = 'window' and window_id is not null and window_app is not null and url is null
    and profile_id is null and profile_name is null and plugin_id is null and page_binding is null)
  or (kind = 'phone' and url is null and profile_id is null and profile_name is null
    and plugin_id is null and window_id is null and window_app is null and page_binding is null)
  or (kind = 'plugin' and plugin_id is not null and url is null and profile_id is null and profile_name is null
    and window_id is null and window_app is null and page_binding is null)
);
drop index personal_tabs_app;
create unique index personal_tabs_plugin on personal_tabs(owner_id, plugin_id) where kind = 'plugin';

do $$
declare
  card_check name;
  definition text;
begin
  select conname, pg_get_constraintdef(oid) into strict card_check, definition
    from pg_constraint where conrelid = 'transcript_items'::regclass and contype = 'c'
      and strpos(pg_get_constraintdef(oid), quote_literal('app')) > 0;
  execute format('alter table transcript_items drop constraint %I', card_check);
  update transcript_items set kind = 'plugin' where kind = 'app';
  execute format('alter table transcript_items add constraint %I %s',
    card_check, replace(definition, quote_literal('app'), quote_literal('plugin')));
end $$;
drop index transcript_root_activity;
create index transcript_root_activity on transcript_items(thread_id, position desc, id desc)
  where visible and node_id is null and kind in ('message','tool','place','plugin','request','node');

create table plugin_schedule_authority (
  plugin_id text not null references plugin_registry_plugins(id) on delete cascade,
  schedule_name text not null,
  enabler_connection_id text references agent_connections(id) on delete cascade,
  mode_ceiling text not null check (mode_ceiling in ('full-access', 'auto', 'auto-accept-edits', 'approval-required')),
  admitted_grant_revision integer,
  enabler_thread_id text references threads(id) on delete set null,
  updated_at timestamptz not null,
  primary key (plugin_id, schedule_name),
  check ((enabler_connection_id is null) = (admitted_grant_revision is null))
);
create index plugin_schedule_enabler on plugin_schedule_authority (enabler_connection_id)
  where enabler_connection_id is not null;
do $$
begin
  if to_regclass('plugin_engine.plugin_engine_schedules') is not null then
    insert into plugin_schedule_authority (plugin_id, schedule_name, mode_ceiling, updated_at)
    select schedule.app, schedule.name,
      case when bool_or(schedule.approval_mode = 'browser') then 'approval-required' else 'full-access' end,
      now()
    from plugin_engine.plugin_engine_schedules schedule
    join plugin_registry_plugins plugin on plugin.id = schedule.app
    where schedule.owner = 'personal' and schedule.enabled
    group by schedule.app, schedule.name;
  end if;
end $$;
alter table plugin_executions add column scheduled_run_id text unique,
  add column scheduled_version integer constraint plugin_executions_positive_scheduled_version check (scheduled_version > 0),
  add constraint plugin_executions_scheduled_version_check check
    ((scheduled_run_id is null) = (scheduled_version is null)),
  drop constraint plugin_executions_origin_check,
  add constraint plugin_executions_origin_check check (
    num_nonnulls(run_id, occurrence_id, watch_activation_id, agent_session_id, owner_call_digest,
      scheduled_run_id) = 1
    and (thread_id is not null or owner_call_digest is not null or scheduled_run_id is not null)
    and (owner_call_digest is null) = (owner_call_version is null));

drop trigger mirror_registry_app on apps;
drop trigger mirror_registry_app_update on apps;
drop trigger mirror_registry_app on app_versions;
drop trigger mirror_registry_app_update on app_versions;
drop trigger mirror_registry_app on app_servers;
drop trigger mirror_registry_app_update on app_servers;
drop trigger registry_link_app_move on app_servers;
drop trigger mirror_registry_app_data on app_access;
drop trigger mirror_registry_app_data on app_kv;
drop trigger mirror_registry_local_source on plugins;
drop trigger mirror_registry_local_source on integration_installations;
drop trigger mirror_registry_local_source on integration_servers;
drop trigger mirror_registry_local_secret on integration_server_secrets;

do $$
declare
  relation regclass;
begin
  foreach relation in array array[
    to_regclass('plugin_engine.plugin_engine_apps'),
    to_regclass('plugin_engine.plugin_engine_deployments'),
    to_regclass('plugin_engine.opensteer_resource_creations')
  ] loop
    if relation is not null then
      execute format('drop trigger if exists mirror_registry_engine on %s', relation);
    end if;
  end loop;
end $$;

drop function mirror_registry_app(), mirror_registry_app_data();
drop function registry_app_identity(apps), registry_app_version(app_versions), registry_app_server(app_servers),
  registry_app_active(apps), registry_drop_app(text), registry_sync_app(text);
drop function mirror_registry_local_source(), mirror_registry_local_secret(), registry_local_secret(text),
  registry_local_tool_catalog(text, text, integer, bigint), registry_local_package(text),
  registry_local_server(text), registry_package_versions(text, text, jsonb), registry_local_id(text, text),
  registry_local_namespace(text, text), registry_launch_digest(jsonb), registry_launch_json(jsonb),
  registry_canonical_grant(jsonb);
drop function registry_link_app_move(), registry_link_component_move(text, integer),
  registry_activate_stopped_component(text, text);
drop function install_engine_plugin_registry_adapter(), mirror_registry_engine(),
  registry_engine_app(text), registry_engine_install(text, text, jsonb);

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

  for plugin_key in
    select placement.plugin_id from plugin_servers placement
    join plugin_registry_plugins plugin on plugin.id = placement.plugin_id
    where not placement.retired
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
    update plugin_servers set desired_state = 'stopped', retired = true,
      runtime_requested = false, runtime_failed = false, runtime_start_key = null,
      runtime_owner_attempt_id = null where plugin_id = plugin_key;
  end loop;
  return null;
end $$;

-- Retain package provenance and the original Runner data key.
update plugin_registry_plugins plugin
  set source = plugin.source || jsonb_build_object('packageId', package.id, 'packageName', package.name)
  from plugin_registry_ids mapping join plugins package on package.id = mapping.package_id
  where mapping.plugin_id = plugin.id;

update plugin_registry_plugins plugin
  set source = plugin.source || jsonb_build_object('installation', jsonb_build_object(
    'id', installation.id, 'name', installation.name, 'title', installation.title,
    'description', installation.description, 'version', installation.version,
    'pluginId', installation.plugin_id, 'sourceKind', installation.source_kind,
    'trust', installation.trust, 'manifest', installation.manifest, 'provenance', installation.provenance,
    'status', installation.status, 'revision', installation.revision,
    'createdAt', to_char(installation.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(installation.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
  from integration_installations installation
  join integration_servers server on server.installation_id = installation.id and server.transport->>'type' = 'runner'
  join plugin_registry_ids mapping on mapping.kind = 'local-server' and mapping.legacy_id = server.id
  where mapping.plugin_id = plugin.id;

update plugin_registry_versions version
  set server = version.server || jsonb_build_object('connectionRequirement', legacy.connection_requirement)
  from integration_servers legacy
  where version.server->>'backendServerId' = legacy.id and legacy.transport->>'type' = 'runner';

alter table plugin_server_attempts add column transport_resource_id text;
update plugin_server_attempts attempt
set resource_id = coalesce(component.parent_plugin_id, mapping.plugin_id),
  transport_resource_id = case when attempt.backend = 'mcp' then mapping.legacy_id else attempt.resource_id end
from plugin_registry_ids mapping
left join plugin_server_components component on component.plugin_id = mapping.plugin_id
where attempt.resource_id in (mapping.legacy_id, mapping.plugin_id)
  and attempt.resource_id is distinct from coalesce(component.parent_plugin_id, mapping.plugin_id);

update plugin_servers placement
set plugin_id = component.parent_plugin_id, version = parent.active_version
from plugin_server_components component
join plugin_registry_plugins parent on parent.id = component.parent_plugin_id
join plugin_registry_versions active on (active.plugin_id, active.version) = (parent.id, parent.active_version)
where placement.plugin_id = component.plugin_id and active.server_component_id = component.plugin_id;

alter table plugin_server_secrets drop constraint plugin_server_secrets_pkey,
  add primary key (plugin_id, computer_id, sealed_record_id);
update plugin_server_secrets secret set plugin_id = component.parent_plugin_id
from plugin_server_components component where secret.plugin_id = component.plugin_id;

with target as (
  select distinct on (tool.id) tool.id, version.plugin_id, version.version
  from plugin_server_tools tool
  join plugin_registry_versions version on (version.server_component_id, version.server_component_version)
    = (tool.plugin_id, tool.version)
  join plugin_registry_plugins parent on parent.id = version.plugin_id
  order by tool.id, (version.version = parent.active_version) desc, version.version desc
)
update plugin_server_tools tool set plugin_id = target.plugin_id, version = target.version
from target where target.id = tool.id;

insert into plugin_server_tool_definitions (plugin_id, version, generation, definitions, updated_at)
select version.plugin_id, version.version, definition.generation, definition.definitions, definition.updated_at
from plugin_server_tool_definitions definition
join plugin_registry_versions version on (version.server_component_id, version.server_component_version)
  = (definition.plugin_id, definition.version);

create unique index plugin_registry_sandbox_deployment
  on plugin_registry_versions ((sandbox->>'deploymentId')) where sandbox is not null;

drop view plugin_active_server_links, plugin_registry_active_packages;
set constraints all immediate;
alter table plugin_registry_versions drop column server_component_id, drop column server_component_version,
  drop column server_component_tool_names;
delete from plugin_registry_plugins plugin using plugin_server_components component
  where plugin.id = component.plugin_id;
drop table plugin_server_components, plugin_registry_ids, plugin_registry_version_ids;

create temporary table plugin_cutover_runner_servers on commit drop as
  select id, installation_id from integration_servers where transport->>'type' = 'runner';
delete from integration_tools where server_id in (select id from plugin_cutover_runner_servers);
delete from integration_tool_definitions where server_id in (select id from plugin_cutover_runner_servers);
delete from integration_servers where id in (select id from plugin_cutover_runner_servers);
delete from integration_installations installation
  where installation.id in (select installation_id from plugin_cutover_runner_servers)
    and not exists(select 1 from integration_servers server where server.installation_id = installation.id);
alter table integration_servers drop column approved_launch_digest, drop column runtime_version,
  drop column runtime_requested, drop column runtime_failed, drop column runtime_start_key,
  drop column runtime_owner_attempt_id;

alter table computer_app_setup_requests drop constraint computer_app_setup_requests_kind_check,
  add constraint computer_app_setup_requests_kind_check check (kind in ('app', 'policy'));
drop table app_kv, app_access, app_servers, app_versions, apps, integration_server_secrets, plugin_versions, plugins;
`;
