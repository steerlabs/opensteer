import { sql, type Kysely } from "kysely";

export const mainComputerAutoMoveMigrationName = "0167_main_computer_auto_move_declined";

/**
 * Cloud Computer ids for which an automatic move (triggered by buying a Cloud Computer) was
 * cancelled or failed, so the lease keeper does not loop trying to start it again. The person can
 * still start a move to that computer manually from the Change dialog.
 */
export async function applyMainComputerAutoMove(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table main_computer
      add column if not exists declined_cloud_computer_ids jsonb not null default '[]'::jsonb
        check (jsonb_typeof(declined_cloud_computer_ids) = 'array')
  `.execute(database);
}
