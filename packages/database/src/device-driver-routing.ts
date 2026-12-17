import { sql } from "kysely";

/**
 * `deviceDriverRouting` in SQL, keyed as the Host keys it, on the device's platform: whether a
 * `deviceDrivers` slot's Runner speaks for its device (joined as `devices`) directly, as the
 * device's own app or an Android phone's screen helper, rather than relaying it, as a Mac driving an
 * iPhone's screen does.
 */
export function directDriverSlot() {
  return sql<boolean>`(${sql.ref("deviceDrivers.role")} = 'self' or ${sql.ref("devices.platform")} = 'android')`;
}
