import { noHomeAddresses, ThisHomeAddressSet } from "@opensteer/shared/homeAddress";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

const none = new ThisHomeAddressSet(noHomeAddresses);
// A database and every transaction on it share one adapter.
const homes = new WeakMap<object, () => ThisHomeAddressSet>();

/** Where the person acts as themselves at the Home whose database this is (`authorizePageAddress`). */
export function homeAddressesOf(database: Kysely<DatabaseSchema>): ThisHomeAddressSet {
  return homes.get(database.getExecutor().adapter)?.() ?? none;
}

/** The Home's process says which they are, as they are now. */
export function shareHomeAddresses(
  database: Kysely<DatabaseSchema>,
  current: () => ThisHomeAddressSet,
): void {
  homes.set(database.getExecutor().adapter, current);
}
