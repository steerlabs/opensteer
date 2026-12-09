/**
 * Stage 5 removes these adapters along with the app source tables.
 *
 * An adapter is never stricter than the legacy store it mirrors: a row the app tables accept
 * still commits. A version without a payload projects as pruned, and an active pointer whose
 * version does not exist (yet) projects as no active version. The backfill reports such rows
 * as warnings; the stage 5 drop gate asserts integrity before the source tables go.
 */
export const PLUGIN_REGISTRY_APPS_SQL = `
-- Deferred, so a writer can create an app and its data rows before the registry row exists.
create table plugin_access (
  id uuid primary key,
  plugin_id text not null references plugin_registry_plugins(id) on delete cascade
    deferrable initially deferred,
  kind text not null check (kind = 'link'),
  granted_by jsonb not null,
  created_at timestamptz not null,
  expires_at timestamptz check (expires_at > created_at),
  revoked_at timestamptz,
  last_used_at timestamptz,
  external_link text
);
create index plugin_access_live on plugin_access(plugin_id) where revoked_at is null;

create table plugin_kv (
  plugin_id text not null references plugin_registry_plugins(id) on delete cascade
    deferrable initially deferred,
  key text not null check (char_length(key) between 1 and 200),
  value jsonb not null,
  size_bytes integer not null check (size_bytes >= 0),
  updated_at timestamptz not null default now(),
  primary key (plugin_id, key)
);

create table plugin_hosted_deployments (
  plugin_id text primary key references plugin_registry_plugins(id) on delete cascade
    deferrable initially deferred,
  deployment_id text not null check (deployment_id ~ '^had_[0-9a-f-]{36}$'),
  kind text not null default 'server' check (kind in ('static','server')),
  status text not null default 'draft' check (status in ('draft','live','unshared','archived')),
  url text not null,
  persistent_data boolean not null default false,
  env_keys jsonb not null default '[]'::jsonb,
  deployed_at timestamptz,
  updated_at timestamptz not null default now(),
  live_version integer check (live_version >= 1),
  operation_stage text check (operation_stage in ('packaging','uploading','building','starting','checking')),
  operation_version integer check (operation_version >= 1),
  operation_started_at timestamptz,
  operation_cancelling boolean not null default false,
  failure_stage text check (failure_stage in ('packaging','uploading','building','starting','checking')),
  failure_version integer check (failure_version >= 1),
  failure_message text,
  failed_at timestamptz,
  unshared_at timestamptz,
  cleanup_at timestamptz,
  archived_at timestamptz,
  live_source_digest text,
  operation_source_digest text,
  operation_id text,
  operation_connection_id text,
  failure_source_digest text
);
-- The legacy hosted row names its versions without a foreign key, and can name one before its
-- version row is projected. The stage 4 hosted cutover adds same-plugin version keys.

create table plugin_hosted_cleanup_queue (
  plugin_id text primary key,
  created_at timestamptz not null,
  deployment_id text,
  operation_id text
);

-- Legacy foreign keys set a removed task or Run to null before these deferred adapters run,
-- so app task, Run and version author references are current.
create function registry_app_identity(app apps) returns void language sql as $$
  insert into plugin_registry_ids (kind, legacy_id, plugin_id) values ('app', app.id, app.id)
    on conflict (kind, legacy_id) do nothing;
  insert into plugin_registry_plugins
    (id, owner_id, name, source, thread_id, run_id, creation_key, origin_connection_id,
     latest_version, active_version_base, deleting, created_at, updated_at)
  values
    (app.id, app.owner_id, app.name, '{"kind":"app"}', app.thread_id, app.run_id, app.creation_key,
     (select connection.id from runs run join agent_connections connection on connection.id = run.connection_id
       where run.id = app.run_id and connection.user_id = app.owner_id),
     app.latest_version, app.active_version_base, app.deleting, app.created_at, app.updated_at)
  on conflict (id) do update set
    owner_id = excluded.owner_id, name = excluded.name, thread_id = excluded.thread_id, run_id = excluded.run_id,
    creation_key = excluded.creation_key,
    origin_connection_id = coalesce(plugin_registry_plugins.origin_connection_id, excluded.origin_connection_id),
    latest_version = excluded.latest_version,
    active_version_base = excluded.active_version_base,
    deleting = excluded.deleting, updated_at = excluded.updated_at
  where (plugin_registry_plugins.owner_id, plugin_registry_plugins.name, plugin_registry_plugins.thread_id,
      plugin_registry_plugins.run_id, plugin_registry_plugins.creation_key, plugin_registry_plugins.origin_connection_id,
      plugin_registry_plugins.latest_version, plugin_registry_plugins.active_version_base,
      plugin_registry_plugins.deleting, plugin_registry_plugins.updated_at)
    is distinct from (excluded.owner_id, excluded.name, excluded.thread_id, excluded.run_id, excluded.creation_key,
      coalesce(plugin_registry_plugins.origin_connection_id, excluded.origin_connection_id),
      excluded.latest_version, excluded.active_version_base, excluded.deleting, excluded.updated_at)
$$;

-- A legacy version without a payload has nothing to serve: it projects as pruned at its creation.
create function registry_app_version(item app_versions) returns void language sql as $$
  insert into plugin_registry_versions
    (plugin_id, version, pages, server, page_source, created_by_run, publish_caller_key,
     publish_key, pruned_at, created_at)
  values
    (item.app_id, item.version, case
      when item.bundle is not null then jsonb_build_object('bundle', item.bundle, 'sizeBytes', item.size_bytes)
      when item.sha256 is not null then jsonb_build_object('sha256', item.sha256, 'sizeBytes', item.size_bytes)
    end, case when item.server is not null then
      jsonb_build_object('kind','http','source',case when item.server ? 'snapshotDigest'
        then 'package' else 'in-place' end,'page',true,'spec',item.server)
    end, case when item.server is not null then 'server'
      when item.bundle is not null or item.sha256 is not null then 'pages' end,
    item.created_by_run, case when item.created_by_run is not null
      then jsonb_build_array('app', item.created_by_run)::text end, item.publish_key,
    coalesce(item.pruned_at,
      case when num_nonnulls(item.sha256, item.bundle, item.server) = 0 then item.created_at end),
    item.created_at)
  on conflict (plugin_id, version) do update set pages = excluded.pages, server = excluded.server,
    page_source = excluded.page_source, created_by_run = excluded.created_by_run, pruned_at = excluded.pruned_at
  where (plugin_registry_versions.pages, plugin_registry_versions.server, plugin_registry_versions.page_source,
      plugin_registry_versions.created_by_run, plugin_registry_versions.pruned_at)
    is distinct from (excluded.pages, excluded.server, excluded.page_source, excluded.created_by_run,
      excluded.pruned_at)
$$;

-- Legacy writers can move the active pointer before inserting its version: the registry points
-- at a version only once it exists, and placement follows the registry's active version.
create function registry_app_active(app apps) returns void language plpgsql as $$
declare
  active integer := nullif(case when app.active_version_base = app.latest_version
    then coalesce(app.active_version, app.latest_version) else app.latest_version end, 0);
begin
  if active > app.latest_version or not exists (select 1 from plugin_registry_versions
    where plugin_id = app.id and version = active)
  then active := null; end if;
  update plugin_registry_plugins set active_version = active
    where id = app.id and active_version is distinct from active;
  update plugin_servers set version = active
    where plugin_id = app.id and version is distinct from active;
end $$;

create function registry_app_server(item app_servers) returns void language sql as $$
  insert into plugin_servers
    (plugin_id, version, computer_id, port, desired_state, generation, last_error, updated_at)
  select app.id, app.active_version, item.computer_id, item.port, item.desired_state,
    item.generation, item.last_error, clock_timestamp()
  from plugin_registry_plugins app join runners computer on computer.id = item.computer_id
  where app.id = item.app_id
  on conflict (plugin_id) do update set version = excluded.version, computer_id = excluded.computer_id,
    port = excluded.port, desired_state = excluded.desired_state, generation = excluded.generation,
    last_error = excluded.last_error, updated_at = excluded.updated_at
  where (plugin_servers.version, plugin_servers.computer_id, plugin_servers.port, plugin_servers.desired_state,
    plugin_servers.generation, plugin_servers.last_error) is distinct from (excluded.version, excluded.computer_id,
    excluded.port, excluded.desired_state, excluded.generation, excluded.last_error)
$$;

create function registry_drop_app(app_key text) returns void language sql as $$
  delete from plugin_registry_plugins plugin using plugin_registry_ids mapping
    where plugin.id = mapping.plugin_id and mapping.kind = 'app' and mapping.legacy_id = app_key
$$;

-- The whole app, in identity, ordered version, then placement order: the backfill and a rerun.
-- Every write is guarded, so a rerun over a projected app changes no row.
create function registry_sync_app(app_key text) returns void language plpgsql as $$
declare
  app apps%rowtype;
  item app_versions%rowtype;
  placement app_servers%rowtype;
begin
  select * into app from apps where id = app_key;
  if not found then perform registry_drop_app(app_key); return; end if;
  perform registry_app_identity(app);
  for item in select source.* from app_versions source where source.app_id = app_key
    order by source.version loop perform registry_app_version(item);
  end loop;
  perform registry_app_active(app);
  select * into placement from app_servers where app_id = app_key;
  if found then perform registry_app_server(placement);
  else delete from plugin_servers where plugin_id = app_key; end if;
end $$;

select registry_sync_app(id) from apps order by id;

do $$
declare
  pruned text;
  inactive text;
begin
  select string_agg(app_id || ' v' || version, ', ' order by app_id, version) into pruned from (select app_id, version from app_versions
      where pruned_at is null and num_nonnulls(sha256, bundle, server) = 0 order by app_id, version limit 20) item;
  if pruned is not null then
    raise warning 'Plugin registry: app versions without a payload were projected as pruned (first 20): %', pruned;
  end if;
  select string_agg(id, ', ' order by id) into inactive
    from (select app.id from apps app join plugin_registry_plugins plugin on plugin.id = app.id
      where plugin.active_version is null and app.latest_version > 0
      order by app.id limit 20) item;
  if inactive is not null then
    raise warning 'Plugin registry: apps whose active version is missing were projected without one (first 20): %', inactive;
  end if;
end $$;

-- Each event projects only what it changed; the registry rows of a removed app go with it.
create function mirror_registry_app() returns trigger language plpgsql as $$
declare
  app_key text;
  app apps%rowtype;
  item app_versions%rowtype;
  placement app_servers%rowtype;
begin
  if tg_table_name = 'apps' then app_key := coalesce(new.id, old.id);
  else app_key := coalesce(new.app_id, old.app_id); end if;
  select * into app from apps where id = app_key;
  if not found then perform registry_drop_app(app_key); return null; end if;
  perform registry_app_identity(app);
  case tg_table_name
  when 'apps' then perform registry_app_active(app);
  when 'app_versions' then
    select * into item from app_versions where app_id = app_key and version = coalesce(new.version, old.version);
    if found then perform registry_app_version(item);
    else delete from plugin_registry_versions where plugin_id = app_key and version = old.version; end if;
    perform registry_app_active(app);
  when 'app_servers' then
    select * into placement from app_servers where app_id = app_key;
    if found then perform registry_app_server(placement);
    else delete from plugin_servers where plugin_id = app_key; end if;
  end case;
  return null;
end $$;
create constraint trigger mirror_registry_app after insert or delete on apps
  deferrable initially deferred for each row execute function mirror_registry_app();
create constraint trigger mirror_registry_app_update after update on apps
  deferrable initially deferred for each row
  when ((old.owner_id, old.name, old.thread_id, old.run_id, old.creation_key, old.latest_version,
      old.active_version, old.active_version_base, old.deleting, old.updated_at)
    is distinct from (new.owner_id, new.name, new.thread_id, new.run_id, new.creation_key, new.latest_version,
      new.active_version, new.active_version_base, new.deleting, new.updated_at))
  execute function mirror_registry_app();
create constraint trigger mirror_registry_app after insert or delete on app_versions
  deferrable initially deferred for each row execute function mirror_registry_app();
create constraint trigger mirror_registry_app_update after update on app_versions
  deferrable initially deferred for each row
  when ((old.sha256, old.size_bytes, old.bundle, old.server, old.created_by_run, old.pruned_at)
    is distinct from (new.sha256, new.size_bytes, new.bundle, new.server, new.created_by_run, new.pruned_at))
  execute function mirror_registry_app();
create constraint trigger mirror_registry_app after insert or delete on app_servers
  deferrable initially deferred for each row execute function mirror_registry_app();
create constraint trigger mirror_registry_app_update after update on app_servers
  deferrable initially deferred for each row
  when ((old.computer_id, old.port, old.desired_state, old.generation, old.last_error)
    is distinct from (new.computer_id, new.port, new.desired_state, new.generation, new.last_error))
  execute function mirror_registry_app();

insert into plugin_access
  (id, plugin_id, kind, granted_by, created_at, expires_at, revoked_at, last_used_at, external_link)
  select id, app_id, kind, granted_by, created_at, expires_at, revoked_at, last_used_at, external_link
  from app_access;
insert into plugin_kv (plugin_id, key, value, size_bytes, updated_at)
  select app_id, key, value, size_bytes, updated_at from app_kv;
insert into plugin_hosted_deployments
  (plugin_id, deployment_id, kind, status, url, persistent_data, env_keys, deployed_at, updated_at,
   live_version, operation_stage, operation_version, operation_started_at, operation_cancelling,
   failure_stage, failure_version, failure_message, failed_at, unshared_at, cleanup_at, archived_at)
  select app_id, deployment_id, kind, status, url, persistent_data, env_keys, deployed_at, updated_at,
    live_version, operation_stage, operation_version, operation_started_at, operation_cancelling,
    failure_stage, failure_version, failure_message, failed_at, unshared_at, cleanup_at, archived_at
  from app_hosted_deployments;
insert into plugin_hosted_cleanup_queue (plugin_id, created_at)
  select app_id, created_at from app_hosted_cleanup_queue;

create function mirror_registry_app_data() returns trigger language plpgsql as $$
begin
  case tg_table_name
  when 'app_access' then
    if tg_op = 'DELETE' then delete from plugin_access where id = old.id;
    else
      insert into plugin_access
        (id, plugin_id, kind, granted_by, created_at, expires_at, revoked_at, last_used_at, external_link)
      values (new.id, new.app_id, new.kind, new.granted_by, new.created_at, new.expires_at, new.revoked_at,
        new.last_used_at, new.external_link)
      on conflict (id) do update set expires_at = excluded.expires_at, revoked_at = excluded.revoked_at,
        last_used_at = excluded.last_used_at, external_link = excluded.external_link
      where (plugin_access.expires_at, plugin_access.revoked_at, plugin_access.last_used_at,
          plugin_access.external_link)
        is distinct from (excluded.expires_at, excluded.revoked_at, excluded.last_used_at, excluded.external_link);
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
  when 'app_hosted_deployments' then
    if tg_op = 'DELETE' then delete from plugin_hosted_deployments where plugin_id = old.app_id;
    else
      insert into plugin_hosted_deployments
        (plugin_id, deployment_id, kind, status, url, persistent_data, env_keys, deployed_at, updated_at,
         live_version, operation_stage, operation_version, operation_started_at, operation_cancelling,
         failure_stage, failure_version, failure_message, failed_at, unshared_at, cleanup_at, archived_at)
      values (new.app_id, new.deployment_id, new.kind, new.status, new.url, new.persistent_data, new.env_keys,
        new.deployed_at, new.updated_at, new.live_version, new.operation_stage, new.operation_version,
        new.operation_started_at, new.operation_cancelling, new.failure_stage, new.failure_version,
        new.failure_message, new.failed_at, new.unshared_at, new.cleanup_at, new.archived_at)
      on conflict (plugin_id) do update set
        deployment_id = excluded.deployment_id, kind = excluded.kind, status = excluded.status,
        url = excluded.url, persistent_data = excluded.persistent_data,
        env_keys = excluded.env_keys, deployed_at = excluded.deployed_at, updated_at = excluded.updated_at,
        live_version = excluded.live_version, operation_stage = excluded.operation_stage,
        operation_version = excluded.operation_version, operation_started_at = excluded.operation_started_at,
        operation_cancelling = excluded.operation_cancelling,
        failure_stage = excluded.failure_stage, failure_version = excluded.failure_version,
        failure_message = excluded.failure_message, failed_at = excluded.failed_at,
        unshared_at = excluded.unshared_at, cleanup_at = excluded.cleanup_at, archived_at = excluded.archived_at
      where (plugin_hosted_deployments.deployment_id, plugin_hosted_deployments.kind,
          plugin_hosted_deployments.status, plugin_hosted_deployments.url,
          plugin_hosted_deployments.persistent_data, plugin_hosted_deployments.env_keys,
          plugin_hosted_deployments.deployed_at, plugin_hosted_deployments.updated_at,
          plugin_hosted_deployments.live_version, plugin_hosted_deployments.operation_stage,
          plugin_hosted_deployments.operation_version, plugin_hosted_deployments.operation_started_at,
          plugin_hosted_deployments.operation_cancelling, plugin_hosted_deployments.failure_stage,
          plugin_hosted_deployments.failure_version, plugin_hosted_deployments.failure_message,
          plugin_hosted_deployments.failed_at, plugin_hosted_deployments.unshared_at,
          plugin_hosted_deployments.cleanup_at, plugin_hosted_deployments.archived_at)
        is distinct from (excluded.deployment_id, excluded.kind, excluded.status, excluded.url,
          excluded.persistent_data, excluded.env_keys, excluded.deployed_at, excluded.updated_at,
          excluded.live_version, excluded.operation_stage, excluded.operation_version,
          excluded.operation_started_at, excluded.operation_cancelling, excluded.failure_stage,
          excluded.failure_version, excluded.failure_message, excluded.failed_at, excluded.unshared_at,
          excluded.cleanup_at, excluded.archived_at);
    end if;
  when 'app_hosted_cleanup_queue' then
    if tg_op = 'DELETE' then delete from plugin_hosted_cleanup_queue where plugin_id = old.app_id;
    else
      insert into plugin_hosted_cleanup_queue (plugin_id, created_at) values (new.app_id, new.created_at)
      on conflict (plugin_id) do update set created_at = excluded.created_at
      where plugin_hosted_cleanup_queue.created_at is distinct from excluded.created_at;
    end if;
  end case;
  return null;
end $$;

create trigger mirror_registry_app_data after insert or update or delete on app_access
  for each row execute function mirror_registry_app_data();
create trigger mirror_registry_app_data after insert or update or delete on app_kv
  for each row execute function mirror_registry_app_data();
create trigger mirror_registry_app_data after insert or update or delete on app_hosted_deployments
  for each row execute function mirror_registry_app_data();
create trigger mirror_registry_app_data after insert or update or delete on app_hosted_cleanup_queue
  for each row execute function mirror_registry_app_data();
`;
