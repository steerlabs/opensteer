import { sql, type Kysely } from "kysely";

export const uiSelectionMigrationName = "0253_ui_selection_contract";

export async function applyUiSelection(database: Kysely<unknown>) {
  await sql`
    -- The activator stays with an immutable build, including while it is the previous
    -- choice. Disconnect must still revoke that build before it can be used again.
    alter table ui_builds drop constraint ui_builds_activator_active;
    alter table ui_builds rename column restore_on_standard to previous;
    alter table ui_builds add column replaces text, add column custom_revision text,
      add column desktop_bridge_version integer, add column revoked boolean not null default false;
    update ui_builds set replaces = review->>'replaces', custom_revision = review->>'customRevision',
      activations = greatest(activations, active::int);
    -- Carry the connections of retained predecessors, including those of old proposals.
    with recursive ancestry(child, parent) as (
      select build_id, replaces from ui_builds where replaces is not null
      union
      select a.child, b.replaces from ancestry a join ui_builds b on b.build_id = a.parent
        where b.replaces is not null
    )
    update ui_builds child set carried_connection_ids = array(
      select distinct id from ancestry a join ui_builds parent on parent.build_id = a.parent
        cross join lateral unnest(child.carried_connection_ids || parent.carried_connection_ids ||
          array[parent.publisher_connection_id, parent.activator_connection_id]) id
        where a.child = child.build_id and id is not null order by id
    ) where exists (select 1 from ancestry a join ui_builds p on p.build_id = a.parent
      where a.child = child.build_id);
    update ui_builds set previous = true where activations > 0 and not active
      and build_id in (select replaces from ui_builds where active)
      and platform not in (select platform from ui_builds where previous);
    update ui_builds b set
      files = coalesce((select jsonb_agg(f) from jsonb_array_elements(b.files) f
        where f->>'path' <> 'opensteer-preview.png'), '[]'::jsonb),
      size_bytes = size_bytes - (select sum((f->>'sizeBytes')::int)
        from jsonb_array_elements(b.files) f where f->>'path' = 'opensteer-preview.png')
      where files @> '[{"path":"opensteer-preview.png"}]';
    alter table ui_builds drop column review;
    drop table ui_updates;
    create table ui_release_jobs (
      source text not null, release text not null, primary key(source,release),
      outcome text not null default 'pending' check(outcome in ('pending','updated','failed','skipped','superseded')),
      result text, merged text, reason text
    );
  `.execute(database);
}
