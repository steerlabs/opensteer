import type { ThreadId } from "@opensteer/core";
import {
  backgroundWorkStands,
  backgroundWorkToStop,
  isTaskInboxFull,
  recordBackgroundReport,
  recordBackgroundWork,
  type BackgroundWorkStop,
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
  left: readonly BackgroundWorkStop[] = [],
): Promise<void> {
  for (const stop of [...left, ...(await backgroundWorkToStop(database, threadId))])
    // A computer that just went away hears it when it is back.
    await runners
      .stopBackgroundWork(stop.environmentId, stop.threadId, stop.through)
      .catch(() => undefined);
}

/**
 * Keeps the list of what a task left running, and has its computer end what may not go on there.
 * As access ends or a task moves this is ordered at once. A computer that was away then hears it
 * with its next list, which it sends again every few minutes.
 */
export async function keepBackgroundWork(
  database: Kysely<DatabaseSchema>,
  runners: Pick<RunnerRegistry, "stopBackgroundWork"> | undefined,
  identity: Pick<RunnerIdentity, "bootId" | "environmentIds">,
  list: Parameters<typeof recordBackgroundWork>[2],
): Promise<void> {
  const { bootId: runnerBootId, environmentIds } = identity;
  await recordBackgroundWork(database, { environmentIds, runnerBootId }, list);
  const [environmentId] = environmentIds;
  if (!list.items.length || !environmentId) return;
  if (await backgroundWorkStands(database, environmentIds, list.threadId)) return;
  await runners?.stopBackgroundWork(environmentId, list.threadId, list.sequence);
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
    if (isTaskInboxFull(error)) return false;
    throw error;
  }
}
