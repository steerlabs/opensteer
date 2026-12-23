import { OpensteerError, type ThreadId } from "@opensteer/core";
import {
  backgroundWorkToStop,
  recordBackgroundReport,
  type DatabaseSchema,
} from "@opensteer/database";
import type { RunnerIdentity, RunnerRegistry } from "@opensteer/orchestration";
import type { Kysely } from "kysely";

/**
 * Orders computers to end what the Home was told to stop, for every task or one. An order repeated
 * for work that has ended does nothing, so it goes again whenever a computer comes back.
 */
export async function sendBackgroundWorkStops(
  database: Kysely<DatabaseSchema>,
  runners: Pick<RunnerRegistry, "stopBackgroundWork">,
  threadId?: ThreadId,
): Promise<void> {
  for (const stop of await backgroundWorkToStop(database, threadId))
    // A computer that just went away hears it when it is back.
    await runners
      .stopBackgroundWork(stop.environmentId, stop.threadId, stop.through)
      .catch(() => undefined);
}

/** Keeps news of left-running work. False when the task's inbox is full: it is sent again. */
export async function keepBackgroundReport(
  database: Kysely<DatabaseSchema>,
  identity: Pick<RunnerIdentity, "environmentIds">,
  report: Parameters<typeof recordBackgroundReport>[2],
): Promise<boolean> {
  try {
    await recordBackgroundReport(database, identity.environmentIds, report);
    return true;
  } catch (error) {
    if (error instanceof OpensteerError && error.code === "resource_exhausted") return false;
    throw error;
  }
}
