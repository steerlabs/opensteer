import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const mainComputerLeaseGenerationMigrationName = "0057_main_computer_lease_generation";

/**
 * The main computer's current lease generation, issued by the Account: each Host start's first
 * renewal takes a new one, and only the current one renews or is released. After a release no
 * renewal of it, even one already in flight, is granted; a Host started again after Sign in asks
 * for a new one and renews at once.
 */
export const mainComputerLeaseGenerationMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.deployments
        add column if not exists main_computer_lease_generation integer
    `.execute(database);
  },
};
