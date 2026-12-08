import { sql, type Kysely } from "kysely";

export const mainComputerLeaseFenceMigrationName = "0171_main_computer_lease_fence";

/**
 * `clock_wrong_at` is when the Account last refused this computer's signed proof for its time, so
 * the apps can ask the person to check the date and time; cleared once it is accepted. (A Host
 * never trusts a lease it finds here at start, and its lease generation lives only in memory, so
 * nothing else about the lease needs a column.)
 */
export async function applyMainComputerLeaseFence(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table main_computer
      add column if not exists clock_wrong_at timestamptz
  `.execute(database);
}
