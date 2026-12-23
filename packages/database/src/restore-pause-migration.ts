import { sql, type Kysely } from "kysely";

export const restorePauseMigrationName = "0234_restore_pause";

/** Upgrades leave existing Homes alone. Only the offline restore sets a pause.
 * A standalone Home removes its temporary main computer row on Resume. */
export async function applyRestorePause(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table main_computer
      add column restore_id uuid,
      add column restore_standalone boolean not null default false,
      add check (restore_id is null or lease_until is null)
  `.execute(database);
}
