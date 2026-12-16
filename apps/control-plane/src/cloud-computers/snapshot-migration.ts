import { sql } from "kysely";
import type { Migration } from "kysely/migration";

// Never infer storage from the current settings or missing keys. Both an in-flight payment
// and a Home already sold under the previous scheme keep their original recovery contract.
export const snapshotMigration: Migration = {
  async up(db) {
    await sql`alter table public.cloud_computer_checkouts
      add column disk_snapshots boolean not null default false`.execute(db);
    await sql`alter table public.cloud_computers
      add column disk_snapshots boolean not null default false,
      add column boot_disk_ref text,
      add constraint boot_disk_ref_storage check (boot_disk_ref is null or disk_snapshots),
      add constraint disk_snapshots_no_repository check
        (not disk_snapshots or
          (backup_key_version is null and backup_key_project is null and restore_snapshot is null))`.execute(
      db,
    );
    await sql`create index cloud_computer_open_reservations
        on public.cloud_computer_checkouts (account_id)
        where status = 'open' and target_computer_id is null`.execute(db);
  },
};
