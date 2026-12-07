import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

export const iphoneDeviceKindMigrationName = "0162_iphone_device_kind";

/**
 * The iPhone app's own device was stored as `unknown` (its descriptor names no app), so it was
 * listed under Computers. `deviceKind` now names every iPhone a phone; existing rows follow.
 */
export async function applyIphoneDeviceKind(database: Kysely<DatabaseSchema>) {
  await sql`
    update devices set kind = 'phone'
    where kind = 'unknown' and platform = 'ios' and form = 'phone'
  `.execute(database);
}
