/** Stage 5 removes the package and runner integration adapters. */
export const PLUGIN_REGISTRY_PACKAGES_SQL = `
create function registry_local_id(domain text, legacy_id text) returns text
  language sql immutable strict as $$
  -- A namespace-derived UUIDv8. The domain separates packages, servers, and skills-only copies.
  select 'app_' || (substr(hash, 1, 12) || '8' || substr(hash, 14, 3)
    || 'a' || substr(hash, 18, 15))::uuid::text
  from (select encode(sha256(convert_to('opensteer:plugin:' || domain || ':' || legacy_id, 'UTF8')), 'hex') hash) seed
$$;

create function registry_local_namespace(label text, server_id text) returns text
  language sql immutable strict as $$
  select 'local-' || regexp_replace(left(
    case when slug in ('search', 'constructor', 'prototype', 'then') then 'local-' || slug
      when slug = '' then 'local-tool' else slug end, 48), '-+$', '') || '-' ||
    left(encode(sha256(convert_to('app_server_' || server_id, 'UTF8')), 'hex'), 8)
  from (select trim(both '-' from regexp_replace(
    lower(regexp_replace(normalize(label, NFKD), '[̀-ͯ]', '', 'g') collate "C"), '[^a-z0-9]+', '-', 'g')) slug) names
$$;

-- Launch JSON contains strings, lists and maps. Sort map keys in UTF-16 order to match
-- localMcpLaunchDigest, including environment/header names outside the BMP.
create function registry_launch_json(value jsonb) returns text language sql immutable strict as $$
  select case jsonb_typeof(value)
    when 'object' then (select '{' || coalesce(string_agg(to_json(key)::text || ':' ||
      registry_launch_json(item), ',' order by (
        select string_agg(case when ascii(ch) < 65536 then lpad(to_hex(ascii(ch)), 4, '0')
          else lpad(to_hex(55296 + ((ascii(ch) - 65536) >> 10)), 4, '0') ||
            lpad(to_hex(56320 + ((ascii(ch) - 65536) & 1023)), 4, '0') end, '' order by pos) collate "C"
        from regexp_split_to_table(key, '') with ordinality chr(ch, pos)
      ), key collate "C"), '') || '}' from jsonb_each(value) pair(key, item))
    when 'array' then (select '[' || coalesce(string_agg(registry_launch_json(item), ',' order by pos), '') || ']'
      from jsonb_array_elements(value) with ordinality items(item, pos))
    else value::text end
$$;
create function registry_launch_digest(launch jsonb) returns text language sql immutable strict as $$
  select rtrim(translate(encode(sha256(convert_to(registry_launch_json(
    jsonb_build_object('launch', launch, 'localMcpLaunch', 1)), 'UTF8')), 'base64'), '+/', '-_'), '=')
$$;

create function registry_package_versions(registered_id text, package_key text, descriptor jsonb)
  returns void language sql as $$
  with pending as materialized (
    select legacy.*, (coalesce((
      select max(version) from plugin_registry_versions where plugin_id = registered_id
    ), 0) + row_number() over (order by legacy.created_at, legacy.id))::integer as version
    from plugin_versions legacy
    where legacy.plugin_id = package_key and not exists (
      select 1 from plugin_registry_version_ids existing
      where existing.plugin_id = registered_id and existing.legacy_version_id = legacy.id)
  ), inserted as (
    insert into plugin_registry_versions
      (plugin_id, version, server, package_digest, package_format, package_manifest, created_at)
    select registered_id, pending.version, case when pending.digest = descriptor->'launch'->>'packageDigest'
        then descriptor end, pending.digest, pending.package_format, pending.manifest, pending.created_at
    from pending order by pending.version
    returning version
  )
  insert into plugin_registry_version_ids (plugin_id, legacy_version_id, version)
    select registered_id, pending.id, inserted.version from pending join inserted using (version);

  -- Installation and package writes share one transaction. A version created before
  -- placement may acquire its first exact launch descriptor, once.
  update plugin_registry_versions version set server = descriptor
    from plugin_registry_version_ids mapping
    join plugin_versions legacy on legacy.id = mapping.legacy_version_id
    where version.plugin_id = registered_id and mapping.plugin_id = registered_id
      and version.version = mapping.version and version.server is null
      and legacy.digest = descriptor->'launch'->>'packageDigest';

  update plugin_registry_plugins plugin set latest_version = coalesce((
      select max(version) from plugin_registry_versions where plugin_id = registered_id), 0),
    active_version = (
      select mapping.version from plugin_registry_version_ids mapping join plugins package
        on package.current_version_id = mapping.legacy_version_id and package.id = package_key
      where mapping.plugin_id = registered_id)
    where plugin.id = registered_id;
$$;

create function registry_local_server(server_key text) returns void language plpgsql as $$
declare
  legacy record;
  registered_id text;
  owner_key text;
  runner_key text;
  descriptor jsonb;
  selected_version integer;
  launch_digest text;
begin
  select s.*, i.plugin_id as package_key, i.title, i.description, i.provenance,
    i.status as installation_status, i.created_by, p.installed_by, p.setup_thread_id, p.source,
    coalesce(p.name, i.title) as package_name, p.current_version_id
  into legacy
  from integration_servers s join integration_installations i on i.id = s.installation_id
  left join plugins p on p.id = i.plugin_id
  where s.id = server_key and s.transport->>'type' = 'runner';

  select plugin_id into registered_id from plugin_registry_ids
    where kind = 'local-server' and legacy_id = server_key;

  if legacy.id is null then
    delete from plugin_registry_plugins where id = registered_id;
    return;
  end if;

  if registered_id is null then
    registered_id := registry_local_id('server', server_key);
    if legacy.package_key is not null and (
      select count(*) from integration_servers s
      join integration_installations i on i.id = s.installation_id
      where i.plugin_id = legacy.package_key and s.transport->>'type' = 'runner'
    ) = 1 and not exists (
      select 1 from plugin_registry_ids where plugin_id = registry_local_id('package-server', legacy.package_key)
    ) then
      registered_id := registry_local_id('package-server', legacy.package_key);
    end if;
    insert into plugin_registry_ids values ('local-server', server_key, registered_id, legacy.package_key);
  end if;

  owner_key := coalesce(legacy.installed_by, legacy.created_by, (
    select owner_id from personal_settings where singleton_key = 'personal'
  ));
  if owner_key is null then
    raise exception 'Runner plugin server % has no Home owner', server_key;
  end if;
  if legacy.transport->'launch'->>'type' not in ('stdio', 'streamable-http')
      or legacy.transport->'launch'->>'type' is null then
    raise exception 'Runner plugin server % has an invalid launch', server_key;
  end if;
  runner_key := legacy.transport->>'runnerId';
  launch_digest := registry_launch_digest(legacy.transport->'launch');
  descriptor := jsonb_build_object(
    'kind', case legacy.transport->'launch'->>'type' when 'stdio' then 'stdio' else 'attach' end,
    'page', false, 'source', 'package', 'launch', legacy.transport->'launch',
    'dataKey', coalesce(legacy.transport->'launch'->>'pluginId', legacy.package_key),
    'computerId', runner_key, 'serverName', legacy.name, 'backendServerId', legacy.id,
    'installationId', legacy.installation_id, 'snapshotDigest', legacy.provenance->>'snapshotDigest');

  insert into plugin_registry_plugins
    (id, owner_id, name, namespace, description, source, thread_id, created_at, updated_at)
  values (registered_id, owner_key, legacy.title, registry_local_namespace(legacy.package_name, legacy.id),
    legacy.description, coalesce(legacy.source, '{"kind":"package"}'::jsonb), legacy.setup_thread_id,
    legacy.created_at, legacy.updated_at)
  on conflict (id) do update set name = excluded.name, description = excluded.description,
    source = excluded.source, thread_id = excluded.thread_id, updated_at = excluded.updated_at;

  if legacy.package_key is not null and not exists (
    select 1 from plugin_registry_plugins plugin
    join plugin_registry_version_ids backend
      on (backend.plugin_id, backend.version) = (plugin.id, plugin.active_version)
    join plugin_registry_versions version
      on (version.plugin_id, version.version) = (plugin.id, plugin.active_version)
    where plugin.id = registered_id and backend.legacy_version_id = legacy.current_version_id
      and version.server is not null
  ) then
    perform registry_package_versions(registered_id, legacy.package_key, descriptor);
  end if;
  select active_version into selected_version from plugin_registry_plugins where id = registered_id;
  if legacy.current_version_id is null or selected_version is null then
    -- Direct runner integrations without a package version still have a durable launch.
    -- A changed direct launch gets its own version, with no approval inherited.
    select version into selected_version from plugin_registry_versions where plugin_id = registered_id
      and server = descriptor order by version desc limit 1;
    if selected_version is null then
      select latest_version + 1 into selected_version from plugin_registry_plugins where id = registered_id;
      insert into plugin_registry_versions (plugin_id, version, server, created_at)
        values (registered_id, selected_version, descriptor, legacy.updated_at);
      update plugin_registry_plugins set latest_version = selected_version where id = registered_id;
    end if;
    update plugin_registry_plugins set active_version = selected_version where id = registered_id;
  end if;

  if exists (select 1 from runners where id = runner_key) then
    insert into plugin_servers (plugin_id, version, computer_id, desired_state, generation, last_error, updated_at)
    values (registered_id, selected_version, runner_key,
      case when legacy.status <> 'disabled' and legacy.installation_status <> 'disabled'
        and legacy.approved_launch_digest = launch_digest
        and (legacy.current_version_id is null or exists (
          select 1 from plugin_versions version where version.id = legacy.current_version_id
            and version.digest = descriptor->'launch'->>'packageDigest'
        ))
        and exists (
          select 1 from runners runner
          join device_drivers driver on driver.runner_id = runner.id
          join devices device on device.id = driver.device_id
          where runner.id = runner_key and runner.revoked_at is null and driver.role = 'self'
            and driver.detached_at is null and device.removed_at is null
            and (device.owner_kind = 'deployment' or device.owner_user_id = owner_key)
        ) then 'running' else 'stopped' end,
      legacy.tool_generation, legacy.status_detail, legacy.updated_at)
    on conflict (plugin_id) do update set version = excluded.version, computer_id = excluded.computer_id,
      desired_state = excluded.desired_state, generation = excluded.generation,
      last_error = excluded.last_error, updated_at = excluded.updated_at;
  else
    delete from plugin_servers where plugin_id = registered_id;
  end if;

  -- Retag current declarations at the legacy server's committed generation.
  update plugin_server_tools set version = selected_version, generation = legacy.tool_generation
    where plugin_id = registered_id
      and (version, generation) is distinct from (selected_version, legacy.tool_generation);
  delete from plugin_server_tool_definitions where plugin_id = registered_id
    and (version, generation) is distinct from (selected_version, legacy.tool_generation);
  insert into plugin_server_tool_definitions
    select registered_id, selected_version, legacy.tool_generation, definitions, updated_at
    from integration_tool_definitions where server_id = server_key and connection_id is null
    on conflict (plugin_id, version, generation) do update set definitions = excluded.definitions,
      updated_at = excluded.updated_at;
end $$;

create function registry_local_package(package_key text) returns void language plpgsql as $$
declare
  package plugins%rowtype;
  registered_id text;
  server_key text;
  found_server boolean := false;
begin
  registered_id := registry_local_id('package', package_key);
  select * into package from plugins where id = package_key;
  if not found then
    delete from plugin_registry_plugins plugin using plugin_registry_ids mapping
      where plugin.id = mapping.plugin_id and mapping.kind = 'package' and mapping.legacy_id = package_key;
    return;
  end if;

  for server_key in select s.id from integration_servers s join integration_installations i
    on i.id = s.installation_id where i.plugin_id = package_key and s.transport->>'type' = 'runner'
    order by s.id
  loop
    perform registry_local_server(server_key);
    found_server := true;
  end loop;
  if found_server then
    delete from plugin_registry_plugins plugin using plugin_registry_ids mapping
      where plugin.id = mapping.plugin_id and mapping.kind = 'package' and mapping.legacy_id = package_key;
    return;
  end if;

  insert into plugin_registry_ids values ('package', package_key, registered_id, package_key)
    on conflict (kind, legacy_id) do nothing;
  insert into plugin_registry_plugins (id, owner_id, name, description, source, thread_id, created_at, updated_at)
  select registered_id, coalesce(package.installed_by, settings.owner_id), package.name,
    version.manifest->>'description', package.source, package.setup_thread_id, package.created_at, package.updated_at
  from personal_settings settings left join plugin_versions version on version.id = package.current_version_id
  where singleton_key = 'personal'
  on conflict (id) do update set name = excluded.name, description = excluded.description, source = excluded.source,
    thread_id = excluded.thread_id, updated_at = excluded.updated_at;
  perform registry_package_versions(registered_id, package_key, null);
end $$;

create function mirror_registry_local_source() returns trigger language plpgsql as $$
begin
  case tg_table_name
  when 'plugins' then
    perform registry_local_package(case when tg_op = 'DELETE' then old.id else new.id end);
  when 'integration_installations' then
    if tg_op = 'DELETE' then
      if old.plugin_id is not null then perform registry_local_package(old.plugin_id); end if;
    elsif new.plugin_id is not null then
      perform registry_local_package(new.plugin_id);
    end if;
  when 'integration_servers' then
    if tg_op = 'DELETE' then
      if old.transport->>'type' = 'runner' then
        perform registry_local_server(old.id);
        perform registry_local_package(plugin_id)
          from integration_installations where id = old.installation_id and plugin_id is not null;
      end if;
    elsif new.transport->>'type' = 'runner' or (tg_op = 'UPDATE' and old.transport->>'type' = 'runner') then
      perform registry_local_server(new.id);
      if tg_op = 'INSERT' then
        perform registry_local_package(plugin_id)
          from integration_installations where id = new.installation_id and plugin_id is not null;
      end if;
    end if;
  end case;
  return null;
end $$;

create function registry_local_tool(tool_key text) returns void language sql as $$
  insert into plugin_server_tools
  select tool.id, plugin.id, plugin.active_version, server.tool_generation, tool.name, tool.title,
    tool.description, tool.input_schema, tool.output_schema, tool.annotations, tool.schema_digest,
    tool.definition_names, tool.target, tool.status, tool.created_at, tool.updated_at
  from integration_tools tool
  join integration_servers server on server.id = tool.server_id and server.transport->>'type' = 'runner'
  join plugin_registry_ids mapping on mapping.kind = 'local-server' and mapping.legacy_id = server.id
  join plugin_registry_plugins plugin on plugin.id = mapping.plugin_id
  where tool.id = tool_key and tool.connection_id is null
  on conflict (id) do update set version = excluded.version, generation = excluded.generation,
    name = excluded.name, title = excluded.title, description = excluded.description, input_schema = excluded.input_schema,
    output_schema = excluded.output_schema, annotations = excluded.annotations, schema_digest = excluded.schema_digest,
    definition_names = excluded.definition_names, target = excluded.target, status = excluded.status, updated_at = excluded.updated_at
$$;

create function registry_local_secret(server_key text) returns void language sql as $$
  insert into plugin_server_secrets
  select plugin.id, secret.runner_id, secret.server_id, secret.encrypted_payload, secret.updated_at
  from integration_server_secrets secret
  join plugin_registry_ids mapping on mapping.kind = 'local-server' and mapping.legacy_id = secret.server_id
  join plugin_registry_plugins plugin on plugin.id = mapping.plugin_id
  where secret.server_id = server_key
  on conflict (plugin_id, computer_id) do update set encrypted_payload = excluded.encrypted_payload,
    updated_at = excluded.updated_at
$$;

create function mirror_registry_local_data() returns trigger language plpgsql as $$
begin
  case tg_table_name
  when 'integration_tools' then
    if tg_op = 'DELETE' then delete from plugin_server_tools where id = old.id;
    else perform registry_local_tool(new.id); end if;
  when 'integration_server_secrets' then
    if tg_op in ('DELETE', 'UPDATE') then
      delete from plugin_server_secrets where sealed_record_id = old.server_id and computer_id = old.runner_id;
    end if;
    if tg_op <> 'DELETE' then perform registry_local_secret(new.server_id); end if;
  when 'integration_tool_definitions' then
    if tg_op = 'DELETE' then
      delete from plugin_server_tool_definitions definitions using plugin_registry_ids mapping
        where mapping.kind = 'local-server' and mapping.legacy_id = old.server_id
          and definitions.plugin_id = mapping.plugin_id and old.connection_id is null;
    elsif new.connection_id is null then
      insert into plugin_server_tool_definitions
      select plugin.id, plugin.active_version, server.tool_generation, new.definitions, new.updated_at
      from integration_servers server
      join plugin_registry_ids mapping on mapping.kind = 'local-server' and mapping.legacy_id = server.id
      join plugin_registry_plugins plugin on plugin.id = mapping.plugin_id
      where server.id = new.server_id
      on conflict (plugin_id, version, generation) do update set definitions = excluded.definitions,
        updated_at = excluded.updated_at;
    end if;
  end case;
  return null;
end $$;

select registry_local_package(id) from plugins order by id;
select registry_local_server(s.id) from integration_servers s join integration_installations i
  on i.id = s.installation_id where s.transport->>'type' = 'runner' and i.plugin_id is null order by s.id;
select registry_local_tool(t.id) from integration_tools t join integration_servers s on s.id = t.server_id
  where s.transport->>'type' = 'runner' and t.connection_id is null order by t.id;
select registry_local_secret(server_id) from integration_server_secrets order by server_id;

-- Refuse a current version pointing to another package. The legacy FK checks only existence.
do $$
begin
  if exists (select 1 from plugins package where package.current_version_id is not null and not exists (
    select 1 from plugin_versions version where version.id = package.current_version_id and version.plugin_id = package.id
  )) then raise exception 'Plugin package has a foreign current version'; end if;
end $$;

-- Retain a canonical name for a grant to a removed server. Stage 2 switches stored grants
-- and coverage together. Until then the legacy grant stays readable by the old authority rule.
insert into plugin_registry_ids (kind, legacy_id, plugin_id)
select distinct 'local-server', entry->'target'->>'serverId',
  registry_local_id('server', entry->'target'->>'serverId')
from agent_connections connection cross join lateral jsonb_array_elements(connection.grant::jsonb->'resources') resources(entry)
where entry->>'kind' = 'plugin' and entry->'target'->>'kind' = 'local-server'
  and not exists (select 1 from plugin_registry_ids where kind = 'local-server'
    and legacy_id = entry->'target'->>'serverId');

-- Stage 5 removes the package wire DTO, which has one entry even for a fan-out.
create view plugin_registry_active_packages as
  select distinct on (mapping.package_id) mapping.package_id as id, version.package_digest as digest,
    version.package_manifest as manifest
  from plugin_registry_ids mapping
  join plugin_registry_plugins plugin on plugin.id = mapping.plugin_id
  join plugin_registry_versions version on (version.plugin_id, version.version) = (plugin.id, plugin.active_version)
  where mapping.package_id is not null and version.package_digest is not null
  order by mapping.package_id, mapping.legacy_id;

create constraint trigger mirror_registry_local_source after insert or update or delete on plugins
  deferrable initially deferred for each row execute function mirror_registry_local_source();
create constraint trigger mirror_registry_local_source after insert or update or delete on integration_installations
  deferrable initially deferred for each row execute function mirror_registry_local_source();
create constraint trigger mirror_registry_local_source after insert or update or delete on integration_servers
  deferrable initially deferred for each row execute function mirror_registry_local_source();
create constraint trigger mirror_registry_local_data after insert or update or delete on integration_tools
  deferrable initially deferred for each row execute function mirror_registry_local_data();
create constraint trigger mirror_registry_local_data after insert or update or delete on integration_server_secrets
  deferrable initially deferred for each row execute function mirror_registry_local_data();
create constraint trigger mirror_registry_local_data after insert or update or delete on integration_tool_definitions
  deferrable initially deferred for each row execute function mirror_registry_local_data();
`;
