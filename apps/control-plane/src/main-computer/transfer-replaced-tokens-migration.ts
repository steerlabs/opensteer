import { sql, type Kysely } from "kysely";
import type { Migration } from "kysely/migration";

export const deploymentTransferReplacedTokensMigrationName =
  "0062_deployment_transfer_replaced_tokens";

/**
 * Keeps the SHA-256 hashes of completion tokens that a newer claim replaced on a transfer, so a
 * target whose claim was superseded still gets an authenticated terminal answer from the Account
 * rather than an unauthenticated 404.
 */
export const deploymentTransferReplacedTokensMigration: Migration = {
  async up(database: Kysely<unknown>): Promise<void> {
    await sql`
      alter table public.deployment_transfers
        add column if not exists replaced_completion_token_hashes text[] not null default '{}'::text[]
    `.execute(database);
  },
};
