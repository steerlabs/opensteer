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

/**
 * When the Host should next settle a delivery lease: just after the earliest open lease runs out,
 * or now while a delivery waits past the attempt ceiling. Null while no lease is open and none
 * waits past the ceiling: nothing is due. Its statuses are literals, as in the probe, so this
 * read too probes the claimable index under any plan. The ceiling is a filter on the rows the
 * index finds and not part of its predicate, so it may stay a parameter.
 */
export function deliveryLeaseDeadline(
  database: Kysely<DatabaseSchema>,
  now: Date,
  attemptCeiling: number,
) {
  return database
    .selectFrom("bridgeDeliveries")
    .select(
      sql<Date | null>`min(case
        when status in ('leased', 'attempt-started')
          then claim_expires_at + interval '1 millisecond'
        else ${now}::timestamptz
      end)`.as("deadline"),
    )
    .where((eb) =>
      eb.or([
        eb("status", "in", literals(["leased", "attempt-started"] as const)),
        eb.and([
          eb("status", "in", literals(["pending", "retryable-failed"] as const)),
          eb("attempts", ">=", attemptCeiling),
        ]),
      ]),
    );
}
