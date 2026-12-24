import { sql, type Kysely } from "kysely";

export const retainedChangeBytesMigrationName = "0263_retained_change_bytes";

/**
 * The bytes of the change feed a Home keeps, beside its count of rows, so a commit knows whether
 * the feed is over its size without reading it. Counted once here: the Host that migrates already
 * holds the Deployment's authority, so no other Host adds a row it does not count.
 */
export async function applyRetainedChangeBytes(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table client_sync_state add column retained_change_bytes integer not null default 0;
    update client_sync_state set retained_change_bytes = (
      select coalesce(sum(byte_count), 0) from client_changes
      where client_changes.deployment_id = client_sync_state.deployment_id
    );
  `.execute(database);
}
