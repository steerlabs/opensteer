import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const mainComputerLeaseStartMigrationName = "0063_main_computer_lease_start";

/**
 * Which start of the Host took the current lease generation: the value that Host process made
 * when it started. The same start asking again without a generation (its first answer was lost,
 * or its first request arrived after its own retry) is answered with the generation it already
 * holds, so a Host never loses its lease to its own late request. The starts it replaced are
 * kept too (the most recent few): one of those asking again is an older start, and is told its
 * lease ended instead of taking the lease back from the start that replaced it.
 */
export const mainComputerLeaseStartMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.deployments
        add column if not exists main_computer_lease_start text,
        add column if not exists main_computer_lease_starts_ended text[] not null default '{}'
    `.execute(database);
  },
};
