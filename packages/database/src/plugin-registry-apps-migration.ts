/** Stage 5 removes these adapters along with the app source tables. */
export const PLUGIN_REGISTRY_APPS_SQL = `
create table plugin_access (
  id uuid primary key,
  plugin_id text not null references plugin_registry_plugins(id) on delete cascade,
  kind text not null check (kind = 'link'),
  granted_by jsonb not null,
  created_at timestamptz not null,
  expires_at timestamptz check (expires_at > created_at),
  revoked_at timestamptz,
  last_used_at timestamptz,
  external_link text,
  target text not null check (target in ('home-pages','hosted'))
);
create index plugin_access_live on plugin_access(plugin_id) where revoked_at is null;

create table plugin_kv (
  plugin_id text not null references plugin_registry_plugins(id) on delete cascade,
  key text not null check (char_length(key) between 1 and 200),
  value jsonb not null,
  size_bytes integer not null check (size_bytes >= 0),
  updated_at timestamptz not null default now(),
  primary key (plugin_id, key)
);

create table plugin_hosted_deployments (
  plugin_id text primary key references plugin_registry_plugins(id) on delete cascade,
  deployment_id text not null check (deployment_id ~ '^had_[0-9a-f-]{36}$'),
  url text not null,
  persistent_data boolean not null default false,
  env_keys jsonb not null default '[]'::jsonb,
  deployed_at timestamptz,
  updated_at timestamptz not null default now(),
  live_version integer check (live_version >= 1),
  operation_stage text check (operation_stage in ('packaging','uploading','building','starting','checking')),
  operation_version integer check (operation_version >= 1),
  operation_started_at timestamptz,
  failure_stage text check (failure_stage in ('packaging','uploading','building','starting','checking')),
  failure_version integer check (failure_version >= 1),
  failure_message text,
  failed_at timestamptz,
  live_source_digest text,
  operation_source_digest text,
  operation_id text,
  operation_connection_id text,
  failure_source_digest text,
  foreign key (plugin_id, live_version) references plugin_registry_versions(plugin_id, version)
    deferrable initially deferred,
  foreign key (plugin_id, operation_version) references plugin_registry_versions(plugin_id, version)
    deferrable initially deferred,
  foreign key (plugin_id, failure_version) references plugin_registry_versions(plugin_id, version)
    deferrable initially deferred
);

create table plugin_hosted_cleanup_queue (
  plugin_id text primary key,
  created_at timestamptz not null,
  deployment_id text,
  operation_id text
);

-- Tab and transcript consumers keep their existing app IDs and wire discriminants until cutover.
-- Closed tabs can intentionally name a removed app. Transcript cards follow the existing FK.
alter table personal_tabs add column plugin_id text generated always as (app_id) stored;
alter table transcript_items add column plugin_id text generated always as (app_id) stored;

create function registry_app_identity(app apps) returns void language plpgsql as $$
begin
  insert into plugin_registry_ids (kind, legacy_id, plugin_id) values ('app', app.id, app.id)
    on conflict (kind, legacy_id) do nothing;
  insert into plugin_registry_plugins
    (id, owner_id, name, source, thread_id, run_id, creation_key, origin_connection_id,
     latest_version, active_version_base, deleting, created_at, updated_at)
  values
    (app.id, app.owner_id, app.name, '{"kind":"app"}',
     (select id from threads where id = app.thread_id), (select id from runs where id = app.run_id), app.creation_key,
     (select connection.id from runs run join agent_connections connection on connection.id = run.connection_id
       where run.id = app.run_id and connection.user_id = app.owner_id),
     app.latest_version, app.active_version_base, app.deleting, app.created_at, app.updated_at)
  on conflict (id) do update set
    owner_id = excluded.owner_id, name = excluded.name, thread_id = excluded.thread_id, run_id = excluded.run_id,
    creation_key = excluded.creation_key,
    origin_connection_id = coalesce(plugin_registry_plugins.origin_connection_id, excluded.origin_connection_id),
    latest_version = excluded.latest_version,
    active_version_base = excluded.active_version_base,
    deleting = excluded.deleting, updated_at = excluded.updated_at;

end $$;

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
    (select id from runs where id = item.created_by_run), case when item.created_by_run is not null
      then jsonb_build_array('app', item.created_by_run)::text end, item.publish_key,
    item.pruned_at, item.created_at)
  on conflict (plugin_id, version) do update set pages = excluded.pages, server = excluded.server,
    page_source = excluded.page_source, created_by_run = excluded.created_by_run, pruned_at = excluded.pruned_at
$$;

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

-- Legacy writers can still move the active pointer before inserting its version.
-- Project the committed shape in identity, ordered version, then placement order.
create function registry_sync_app(app_key text) returns void language plpgsql as $$
declare
  app apps%rowtype;
  item app_versions%rowtype;
  placement app_servers%rowtype;
  active integer;
begin
  select * into app from apps where id = app_key;
  if not found then
    delete from plugin_registry_plugins plugin using plugin_registry_ids mapping
      where plugin.id = mapping.plugin_id and mapping.kind = 'app' and mapping.legacy_id = app_key;
    return;
  end if;

  perform registry_app_identity(app);
  for item in
    select source.* from app_versions source left join plugin_registry_versions version
      on (version.plugin_id, version.version) = (source.app_id, source.version)
    where source.app_id = app_key and (version.version is null
      or version.pruned_at is distinct from source.pruned_at
      or version.created_by_run is distinct from (select id from runs where id = source.created_by_run))
    order by source.version
  loop
    perform registry_app_version(item);
  end loop;

  active := nullif(case when app.active_version_base = app.latest_version
    then coalesce(app.active_version, app.latest_version) else app.latest_version end, 0);
  update plugin_registry_plugins set active_version = active
    where id = app_key and active_version is distinct from active;
  select * into placement from app_servers where app_id = app_key;
  if found then perform registry_app_server(placement);
  else delete from plugin_servers where plugin_id = app_key; end if;
end $$;

select registry_sync_app(id) from apps order by id;

alter table transcript_items add foreign key (plugin_id) references plugin_registry_plugins(id)
  on delete no action deferrable initially deferred;

create function mirror_registry_app() returns trigger language plpgsql as $$
begin
  if tg_table_name = 'apps' then
    perform registry_sync_app(case when tg_op = 'DELETE' then old.id else new.id end);
  else
    perform registry_sync_app(case when tg_op = 'DELETE' then old.app_id else new.app_id end);
  end if;
  return null;
end $$;
create constraint trigger mirror_registry_app after insert or update or delete on apps
  deferrable initially deferred for each row execute function mirror_registry_app();
create constraint trigger mirror_registry_app after insert or update of pruned_at, created_by_run or delete on app_versions
  deferrable initially deferred for each row execute function mirror_registry_app();
create constraint trigger mirror_registry_app after insert or update or delete on app_servers
  deferrable initially deferred for each row execute function mirror_registry_app();

insert into plugin_access
  select *, case when external_link is null then 'home-pages' else 'hosted' end from app_access;
insert into plugin_kv select * from app_kv;
insert into plugin_hosted_deployments select * from app_hosted_deployments;
insert into plugin_hosted_cleanup_queue select * from app_hosted_cleanup_queue;

create function mirror_registry_app_data() returns trigger language plpgsql as $$
begin
  case tg_table_name
  when 'app_access' then
    if tg_op = 'DELETE' then delete from plugin_access where id = old.id;
    else
      insert into plugin_access select new.*,
        case when new.external_link is null then 'home-pages' else 'hosted' end
      on conflict (id) do update set expires_at = excluded.expires_at, revoked_at = excluded.revoked_at,
        last_used_at = excluded.last_used_at, external_link = excluded.external_link;
    end if;
  when 'app_kv' then
    if tg_op = 'DELETE' then delete from plugin_kv where plugin_id = old.app_id and key = old.key;
    else
      insert into plugin_kv select new.*
      on conflict (plugin_id, key) do update set value = excluded.value,
        size_bytes = excluded.size_bytes, updated_at = excluded.updated_at;
    end if;
  when 'app_hosted_deployments' then
    if tg_op = 'DELETE' then delete from plugin_hosted_deployments where plugin_id = old.app_id;
    else
      insert into plugin_hosted_deployments select new.*
      on conflict (plugin_id) do update set
        deployment_id = excluded.deployment_id, url = excluded.url, persistent_data = excluded.persistent_data,
        env_keys = excluded.env_keys, deployed_at = excluded.deployed_at, updated_at = excluded.updated_at,
        live_version = excluded.live_version, operation_stage = excluded.operation_stage,
        operation_version = excluded.operation_version, operation_started_at = excluded.operation_started_at,
        failure_stage = excluded.failure_stage, failure_version = excluded.failure_version,
        failure_message = excluded.failure_message, failed_at = excluded.failed_at;
    end if;
  when 'app_hosted_cleanup_queue' then
    if tg_op = 'DELETE' then delete from plugin_hosted_cleanup_queue where plugin_id = old.app_id;
    else
      insert into plugin_hosted_cleanup_queue (plugin_id, created_at) values (new.app_id, new.created_at)
      on conflict (plugin_id) do update set created_at = excluded.created_at;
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
