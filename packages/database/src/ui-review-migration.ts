import { sql, type Kysely } from "kysely";

export const uiReviewMigrationName = "0202_ui_review";

/** Keep historical builds usable. Only new drafts have a recorded baseline. */
export async function applyUiReview(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table ui_builds
      add column review jsonb;
    alter table ui_updates
      add column request text;
    create index ui_updates_by_build on ui_updates(build_id, created_at desc);
  `.execute(database);
}
