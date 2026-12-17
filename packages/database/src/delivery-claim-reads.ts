import { type Kysely, sql } from "kysely";
import type { DatabaseSchema } from "./schema.js";

/**
 * The statuses a claim can act on: exactly those the partial index `bridge_deliveries_claimable`
 * covers. They go into the statement as literals, not parameters. PostgreSQL proves that a query
 * may use a partial index only from constants, so a parameterised list would scan every finished
 * delivery under a generic plan (a named prepared statement, or a pooler that prepares).
 */
const claimableDeliveryStatuses = [
  "pending",
  "retryable-failed",
  "leased",
  "attempt-started",
] as const;

/** Statuses as SQL literals, each keeping its own type for the column it is compared with. */
function literals<Status extends string>(statuses: readonly Status[]) {
  return statuses.map((status) => sql.lit(status));
}

/** Whether any delivery is open: one probe of the claimable index, however long the history. */
export function openDeliveryProbe(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("bridgeDeliveries")
    .select("id")
    .where("status", "in", literals(claimableDeliveryStatuses))
    .limit(1);
}
