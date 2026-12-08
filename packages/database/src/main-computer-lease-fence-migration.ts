import { sql, type Kysely } from "kysely";

export const mainComputerLeaseFenceMigrationName = "0171_main_computer_lease_fence";

/**
 * What keeps a main computer's lease from outliving what the Account granted:
 * - `lease_generation` counts up at each Host start; a renewal answered for an older generation
 *   is never recorded, and the Account fences a released generation's renewals the same way;
 * - `clock_seen_at` is the latest wall-clock time this Home has seen, so a persisted lease is
 *   trusted across a restart only when the clock has not gone back behind it;
 * - `clock_wrong_at` is when the Account last refused this computer's signed proof for its time,
 *   so the apps can ask the person to check the date and time; cleared once it is accepted.
 */
export async function applyMainComputerLeaseFence(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table main_computer
      add column if not exists lease_generation integer not null default 0,
      add column if not exists clock_seen_at timestamptz,
      add column if not exists clock_wrong_at timestamptz
  `.execute(database);
}
