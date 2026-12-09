import { sql, type Kysely } from "kysely";

export const mainComputerLeaseTakenMigrationName = "0183_main_computer_lease_taken";

/**
 * `lease_taken_at` is when the Account told this Host process that a newer start of this same
 * Opensteer (a copy of this computer's disk) holds the lease: this process waits for the rest of
 * its life and the apps say why. Cleared at every Host start, which asks for the lease again.
 */
export async function applyMainComputerLeaseTaken(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table main_computer
      add column if not exists lease_taken_at timestamptz
  `.execute(database);
}
