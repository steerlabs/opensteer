import { sql, type Kysely } from "kysely";

export const guestTabTombstonesMigrationName = "0204_guest_tab_tombstones";

export async function applyGuestTabTombstones(database: Kysely<unknown>): Promise<void> {
  await sql`
    create table if not exists guest_tab_tombstones (
      tab_id_hash text primary key check (tab_id_hash ~ '^[0-9a-f]{64}$'),
      expires_at timestamptz not null
    );
    create index if not exists guest_tab_tombstones_expiry on guest_tab_tombstones (expires_at)
  `.execute(database);
}
