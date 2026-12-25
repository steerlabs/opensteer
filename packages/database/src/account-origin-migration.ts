import { sql, type Kysely } from "kysely";

export const accountOriginMigrationName = "0265_account_origin";

/**
 * Which account of a former main computer an account took the place of, and who was signed in to
 * that one. So each finds its own again when Opensteer moves on or back, and the person can tell
 * which sign-in goes where.
 */
export async function applyAccountOrigin(database: Kysely<unknown>): Promise<void> {
  await sql`alter table harness_instances
    add column came_from text,
    add column was_signed_in_as text`.execute(database);
}
