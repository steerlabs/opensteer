import { sql, type Kysely } from "kysely";

export const phoneLayoutsMigrationName = "0161_phone_layouts_contract";

/**
 * A phone interface becomes a layout: data the Home keeps on the build's row, not an Expo export
 * the phone downloads and runs. A mobile build in the old format can't be served, so it is
 * retired, and the Home returns to the standard phone interface; its blobs go with the next
 * collection. A layout depends on no source revision or app binary, so the phone's update
 * causes and phone runtime versions go too: only web builds have updates. A layout may bring the
 * interface's own web screens: static files stored as a plugin page's are, named on the row.
 * Each build counts the times it was made active: its screens' sessions hold one activation, so
 * a build made active again ends the sessions of the time before.
 */
export async function applyPhoneLayouts(database: Kysely<unknown>): Promise<void> {
  await sql.raw(statements).execute(database);
}

const statements = `
delete from ui_updates where platform = 'mobile';
delete from ui_builds where platform = 'mobile';
alter table ui_builds
  drop column runtime_versions,
  add column layout jsonb,
  add column screens jsonb,
  add column activations integer not null default 0,
  add constraint ui_builds_layout_platform check ((platform = 'mobile') = (layout is not null)),
  add constraint ui_builds_screens_platform check (screens is null or platform = 'mobile');
alter table ui_updates
  drop constraint ui_updates_platform_check,
  add constraint ui_updates_platform_check check (platform = 'web');
`;
