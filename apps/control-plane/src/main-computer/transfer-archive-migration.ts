import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const deploymentTransferArchiveMigrationName = "0064_deployment_transfer_archive";

/**
 * A move's archive rests on the source, which serves it to the target itself. The Account keeps
 * only what the target needs to fetch and open it: the key and download token, sealed, while the
 * transfer is open, and the archive's size and manifest summary.
 *
 * Every transfer still open here was waiting on an archive in Account storage, which no target can
 * claim any more; it is cancelled, so its source unseals and carries on, and the owner can move
 * again.
 */
export const deploymentTransferArchiveMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.deployment_transfers
        add column if not exists sealed_archive text,
        add column if not exists archive_size_bytes bigint,
        add column if not exists archive_manifest jsonb
    `.execute(database);
    await sql`
      update public.deployment_transfers
        set state = 'cancelled', cancelled_at = now()
        where state in ('preparing', 'ready')
    `.execute(database);
  },
};
