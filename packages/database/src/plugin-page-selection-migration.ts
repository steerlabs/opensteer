import { sql, type Kysely } from "kysely";

export async function applyPluginPageSelection(database: Kysely<unknown>) {
  await sql`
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
  `.execute(database);
}
