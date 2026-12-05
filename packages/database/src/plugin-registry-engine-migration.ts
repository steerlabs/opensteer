/** Stage 5 removes the engine catalogue adapter once publication owns canonical IDs. */
export const PLUGIN_REGISTRY_ENGINE_SQL = `
create function registry_engine_app(app_key text) returns void language plpgsql
  set search_path = public, pg_catalog as $$
declare
  legacy record;
  selected_version integer;
  owner_key text;
begin
  select * into legacy from plugin_engine.plugin_engine_apps where id = app_key and owner = 'personal';
  if not found then
    delete from plugin_registry_plugins plugin using plugin_registry_ids mapping
      where mapping.kind = 'engine' and mapping.legacy_id = app_key and plugin.id = mapping.plugin_id;
    return;
  end if;

  select owner_id into owner_key from personal_settings where singleton_key = 'personal';
  if owner_key is null then raise exception 'Engine plugin % has no Home owner', app_key; end if;

  insert into plugin_registry_ids (kind, legacy_id, plugin_id) values ('engine', app_key, app_key)
    on conflict (kind, legacy_id) do nothing;
  insert into plugin_registry_plugins (id, owner_id, name, namespace, source, created_at, updated_at)
    values (app_key, owner_key, legacy.name, case
      when legacy.slug ~ '^(local|plugin)-' then 'plugin-' || left(legacy.slug, 45) || '-' ||
        left(encode(sha256(convert_to(legacy.slug, 'UTF8')), 'hex'), 8)
      else legacy.slug end,
      '{"kind":"engine"}', legacy.created_at at time zone 'UTC', legacy.created_at at time zone 'UTC')
    on conflict (id) do update set name = excluded.name;

  with pending as materialized (
    select deployment.*, (coalesce((
        select max(version) from plugin_registry_version_ids where plugin_id = app_key
      ), 0) + row_number() over (order by deployment.created_at, deployment.id))::integer as version
    from plugin_engine.plugin_engine_deployments deployment
    where deployment.code = legacy.code and deployment.owner = legacy.owner and not exists (
      select 1 from plugin_registry_version_ids where plugin_id = app_key and legacy_version_id = deployment.id)
  ), inserted as (
    insert into plugin_registry_versions (plugin_id, version, sandbox, page_source, created_at)
    select app_key, pending.version, jsonb_build_object(
      'deploymentId', pending.id, 'buildId', pending.build, 'sourceCommit', pending.source_commit,
      'sourceRef', 'deployments/' || pending.id || '/source.json', 'hasPage', to_jsonb(pending)->'has_page'),
      case when to_jsonb(pending)->'has_page' = 'true'::jsonb then 'sandbox' end,
      pending.created_at at time zone 'UTC'
    from pending order by pending.version
    returning version
  )
  insert into plugin_registry_version_ids (plugin_id, legacy_version_id, version)
    select app_key, pending.id, inserted.version from pending join inserted using (version);

  select version into selected_version from plugin_registry_version_ids
    where plugin_id = app_key and legacy_version_id = legacy.active_deployment;
  if legacy.active_deployment is not null and selected_version is null then
    raise exception 'Engine plugin % has a foreign or missing active deployment', app_key;
  end if;
  update plugin_registry_plugins set active_version = selected_version,
    latest_version = coalesce((select max(version) from plugin_registry_versions where plugin_id = app_key), 0),
    updated_at = coalesce((select max(created_at) from plugin_registry_versions where plugin_id = app_key),
      legacy.created_at at time zone 'UTC')
    where id = app_key;
end $$;

create function registry_engine_install(owner_key text, request_key text, receipt jsonb) returns void
  language plpgsql set search_path = public, pg_catalog as $$
declare
  app_key text := receipt->'plugin'->>'id';
begin
  if owner_key <> 'personal' or receipt->>'status' is distinct from 'installed'
    or not exists (select 1 from plugin_engine.plugin_engine_apps where owner = owner_key and id = app_key)
  then return; end if;

  update plugin_registry_versions version set
    publish_caller_key = jsonb_build_array('engine', owner_key)::text, publish_key = request_key
    from plugin_registry_version_ids mapping
    where mapping.plugin_id = app_key and mapping.legacy_version_id = receipt->'version'->>'id'
      and (version.plugin_id, version.version) = (mapping.plugin_id, mapping.version)
      and version.publish_key is null;
  if not exists (select 1 from plugin_registry_version_ids
    where plugin_id = app_key and legacy_version_id = receipt->'version'->>'id')
  then raise exception 'Engine plugin % has a foreign install receipt', app_key; end if;
  update plugin_registry_plugins plugin set source = jsonb_build_object('kind', receipt->>'origin')
    where plugin.id = app_key and receipt->>'origin' in ('catalog','files','mcp','graphql','openapi')
      and exists (select 1 from plugin_registry_version_ids mapping where mapping.plugin_id = app_key
        and mapping.version = plugin.active_version and mapping.legacy_version_id = receipt->'version'->>'id');
end $$;

create function mirror_registry_engine() returns trigger language plpgsql
  set search_path = public, pg_catalog as $$
begin
  case tg_table_name
  when 'plugin_engine_apps' then
    if tg_op = 'DELETE' then perform registry_engine_app(old.id);
    elsif new.owner = 'personal' then perform registry_engine_app(new.id); end if;
  when 'plugin_engine_deployments' then
    if new.owner = 'personal' then
      perform registry_engine_app(id) from plugin_engine.plugin_engine_apps
        where owner = new.owner and code = new.code order by id;
    end if;
  when 'opensteer_resource_creations' then
    if new.kind = 'plugin' and new.owner = 'personal' then
      perform registry_engine_app(new.result->'plugin'->>'id');
      perform registry_engine_install(new.owner, new.key, new.result);
    end if;
  end case;
  return null;
end $$;

-- Called by the Home migration for existing engines and by engine initialization for
-- new Homes. The engine's own DDL and replay ledger keep their existing namespaces.
create function install_engine_plugin_registry_adapter() returns void language plpgsql
  set search_path = public, pg_catalog as $$
begin
  if to_regclass('plugin_engine.plugin_engine_apps') is null
    or to_regclass('plugin_engine.plugin_engine_deployments') is null then return; end if;

  if not exists (select 1 from pg_trigger where tgrelid = 'plugin_engine.plugin_engine_apps'::regclass
      and tgname = 'mirror_registry_engine') then
    perform registry_engine_app(id) from plugin_engine.plugin_engine_apps where owner = 'personal' order by id;
    create constraint trigger mirror_registry_engine after insert or update or delete on plugin_engine.plugin_engine_apps
      deferrable initially deferred for each row execute function mirror_registry_engine();
    create constraint trigger mirror_registry_engine after insert on plugin_engine.plugin_engine_deployments
      deferrable initially deferred for each row execute function mirror_registry_engine();
  end if;

  if to_regclass('plugin_engine.opensteer_resource_creations') is not null and not exists (
    select 1 from pg_trigger where tgrelid = to_regclass('plugin_engine.opensteer_resource_creations')
      and tgname = 'mirror_registry_engine'
  ) then
    perform registry_engine_install(owner, key, result) from plugin_engine.opensteer_resource_creations
      where owner = 'personal' and kind = 'plugin' order by key;
    create constraint trigger mirror_registry_engine after insert on plugin_engine.opensteer_resource_creations
      deferrable initially deferred for each row execute function mirror_registry_engine();
  end if;
end $$;
`;
