import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const mainComputerSignedOutMigrationName = "0055_main_computer_signed_out";

/**
 * Records when the main computer deliberately released its lease on Sign out, so other devices
 * say it is signed out rather than asleep and Restore opens immediately. Cleared by the next
 * granted lease or epoch flip.
 */
export const mainComputerSignedOutMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.deployments
        add column if not exists main_computer_signed_out_at timestamptz
    `.execute(database);
  },
};
