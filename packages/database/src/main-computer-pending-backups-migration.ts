import { sql, type Kysely } from "kysely";

export const mainComputerPendingBackupsMigrationName = "0180_main_computer_pending_backups";

/**
 * The backup of this database the Host has in flight, by scope (the daily one, or a move's): its
 * archive id before the upload starts and its completion once uploaded, so a restart resumes or
 * completes the same backup. The daily one is cleared in the statement that records it completed.
 * About this database only: adopting it elsewhere clears it.
 */
export async function applyMainComputerPendingBackups(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table main_computer
      add column if not exists pending_backups jsonb not null default '{}'::jsonb
  `.execute(database);
}
