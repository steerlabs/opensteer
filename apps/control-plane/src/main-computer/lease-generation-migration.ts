import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const mainComputerLeaseGenerationMigrationName = "0057_main_computer_lease_generation";

/**
 * The newest lease generation the main computer's Host renewed or released with. A Host counts a
 * new generation each time it starts, so a release fences out every renewal of its own generation
 * or older, even one already in flight, while a Host started again after Sign in renews at once.
 * Reset by an epoch flip.
 */
export const mainComputerLeaseGenerationMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.deployments
        add column if not exists main_computer_lease_generation integer
    `.execute(database);
  },
};
