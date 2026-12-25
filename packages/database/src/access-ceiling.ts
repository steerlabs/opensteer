import {
  minThreadAccessMode,
  notAllowedBy,
  notAllowedByCompany,
  threadAccessModeAtMost,
  type ThreadAccessMode,
} from "@opensteer/core";
import type { Kysely } from "kysely";
import { companyOf } from "./company.js";
import type { DatabaseSchema } from "./schema.js";

/** The most freedom the company gives an agent here now; undefined for no limit. */
export function accessCeiling(database: Kysely<DatabaseSchema>): ThreadAccessMode | undefined {
  return companyOf(database).policy?.access ?? undefined;
}

/**
 * Refuses to give more freedom than the ceiling. Less than before is always taken, even where it
 * still is more than the ceiling.
 */
export function assertRaisedWithinCeiling(
  database: Kysely<DatabaseSchema>,
  before: ThreadAccessMode,
  after: ThreadAccessMode,
): void {
  const { policy } = companyOf(database);
  if (
    !policy?.access ||
    threadAccessModeAtMost(after, policy.access) ||
    threadAccessModeAtMost(after, before)
  )
    return;
  throw notAllowedByCompany(notAllowedBy(policy));
}

/**
 * The mode work may act in now, from the one it was given. What was given stays stored as it is,
 * so it counts again when the limit goes.
 */
export function modeWithinCeiling(
  database: Kysely<DatabaseSchema>,
  mode: ThreadAccessMode,
): ThreadAccessMode {
  return minThreadAccessMode(mode, accessCeiling(database));
}
