import { sql, type Transaction } from "kysely";
import type { CommandId } from "@opensteer/core";
import { wakeExecutionCommands } from "./personal-mutation.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

/** Only repeating routines and webhooks have a separate Run now. Use the
 * revision the run carries, even if its schedule has since changed. */
export const acceptsManualRun = sql<boolean>`(trigger_revisions.source->>'kind' = 'webhook'
  or trigger_revisions.source #>> '{schedule,kind}' = 'cron')`;

export const manualFiring = sql<boolean>`(trigger_occurrences.event #>> '{source,kind}' = 'manual'
  and exists (select 1 from trigger_revisions
    where trigger_revisions.id = trigger_occurrences.revision_id
      and trigger_revisions.trigger_id = trigger_occurrences.trigger_id
      and trigger_revisions.script is not null and ${acceptsManualRun})) is true`;

// Only a person using Run now under the paused trigger's lock gets this
// source key. Existing manual runs, including those from older Homes, do not.
export const pausedRunPrefix = "paused:";

/** Stop is durable until the computer reports how the run ended. */
export const firingStopped = sql<boolean>`(trigger_occurrences.error->>'stopRequested') is not distinct from 'true'`;

export function firingOutcome(error: ReturnType<typeof jsonValue> | null) {
  return sql`case when ${firingStopped}
    then coalesce(${error}::jsonb,'{}'::jsonb) || '{"stopRequested":true}'::jsonb
    else ${error}::jsonb end`;
}

/** These checks govern one occurrence. They grant no standing to a paused
 * schedule, its webhook address, a watch or another occurrence. */
export const firingMayRun = sql<boolean>`(not (${firingStopped}) and (
  triggers.status = 'active' or (
    triggers.status = 'paused' and triggers.paused_by in ('person', 'agent', 'connection')
    and triggers.pause_reason is null and ${manualFiring}
    and starts_with(trigger_occurrences.source_key, ${sql.lit(pausedRunPrefix)})
  ))) is true`;

/** A dispatch that never started normally goes back to the queue. A person
 * already stopped this one. The caller holds its occurrence lock. */
export async function cancelStoppedDispatch(
  transaction: Transaction<DatabaseSchema>,
  commandId: CommandId,
  provenNotStarted = false,
) {
  const now = new Date();
  const error = jsonValue({ code: "canceled_by_owner", message: "Canceled before starting." });
  const canceled = await transaction
    .updateTable("commands")
    .set({ lastError: error, status: "failed", updatedAt: now })
    .where("id", "=", commandId)
    .where("status", "=", "dispatched")
    .$if(!provenNotStarted, (query) => query.where("frameSentAt", "is", null))
    .executeTakeFirst();
  if (canceled.numUpdatedRows === 0n) return;
  await transaction
    .updateTable("triggerOccurrences")
    .set({
      status: "canceled",
      error: firingOutcome(error),
      completedAt: now,
      updatedAt: now,
      terminalEvidenceAt: sql`case when connection_id is not null then coalesce(terminal_evidence_at, ${now}) else terminal_evidence_at end`,
      ...(provenNotStarted ? { frameSentAt: null, provenNotStartedAt: now } : {}),
    })
    .where("commandId", "=", commandId)
    .where("status", "=", "running")
    .execute();
  await wakeExecutionCommands(transaction);
}
