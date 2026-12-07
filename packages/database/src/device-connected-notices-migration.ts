import { sql, type Kysely } from "kysely";

export const deviceConnectedNoticesMigrationName = "0161_device_connected_notices";

/**
 * Durable one-row-per-device notice recorded when a person's Mac or phone joins this Opensteer
 * for the first time. Ends when dismissed, when the device is removed, or 7 days after connecting.
 */
export async function applyDeviceConnectedNotices<T>(database: Kysely<T>): Promise<void> {
  await sql`
    create table if not exists device_connected_notices (
      device_id text primary key references devices(id) on delete cascade,
      owner_user_id text not null references users(id) on delete cascade,
      device_name text not null,
      connected_at timestamptz not null,
      dismissed_at timestamptz null
    );
    create index if not exists device_connected_notices_active_idx
      on device_connected_notices (owner_user_id, connected_at desc)
      where dismissed_at is null;
  `.execute(database);
}
