import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const cloudComputerAdoptionMigrationName = "0052_cloud_computer_adoption";

/**
 * A Cloud Computer bought while the account's Opensteer runs on a Mac takes that Opensteer over:
 * it waits, adopting nothing of its own, until a move onto it completes. A computer whose billing
 * lapsed is kept 30 days from then, and the time it lapsed is what that is counted from.
 */
export const cloudComputerAdoptionMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.cloud_computers
        add column if not exists adopt_deployment_id text references public.deployments(id) on delete set null,
        add column if not exists billing_lapsed_at timestamptz
    `.execute(database);
    await sql`
      alter table public.cloud_computer_checkouts
        add column if not exists adopt_deployment_id text references public.deployments(id) on delete set null
    `.execute(database);
    // A computer already suspended for billing lapsed no later than now.
    await sql`
      update public.cloud_computers
        set billing_lapsed_at = now()
        where billing_status <> 'active' and billing_lapsed_at is null
          and tombstoned_at is null and deletion_requested_at is null
    `.execute(database);
  },
};
