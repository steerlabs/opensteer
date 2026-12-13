import { sql, type Kysely } from "kysely";

export const uiRestoreMigrationName = "0205_ui_restore";

/** Older Homes have no reliable activation order. Never infer an approved version from creation dates. */
export async function applyUiRestore(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table ui_builds add column restore_on_standard boolean not null default false;
    create unique index ui_builds_restore_platform on ui_builds (platform) where restore_on_standard;
  `.execute(database);
}
