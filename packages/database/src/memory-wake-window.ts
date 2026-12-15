import type { ThreadId, TriggerId } from "@opensteer/core";
import { sql, type Selectable, type Transaction } from "kysely";
import { changedTasksSubquery } from "./changed-tasks.js";
import { lineageHasPersonalContext } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";

export const lightSourceCheck = 2 * 60 * 60 * 1000;

export function memoryPassWakes(
  transaction: Transaction<DatabaseSchema>,
  workerId: ThreadId,
  triggerId: TriggerId,
) {
  return transaction
    .selectFrom("threadInputs")
    .innerJoin("messages", "messages.id", "threadInputs.messageId")
    .innerJoin("triggerOccurrences", (join) =>
      join.on(
        sql<boolean>`trigger_occurrences.id = thread_inputs.authority_source->>'occurrenceId'`,
      ),
    )
    .leftJoin("runs", "runs.id", "threadInputs.runId")
    .select(({ fn }) => [
      fn.min("messages.createdAt").as("first"),
      sql<Date | null>`max(messages.created_at) filter (where runs.status = 'completed')`.as(
        "completed",
      ),
      sql<
        string | null
      >`(array_agg(runs.id order by messages.created_at desc) filter (where runs.status = 'completed'))[1]`.as(
        "completedRunId",
      ),
    ])
    .where("threadInputs.threadId", "=", workerId)
    .where(sql<string>`thread_inputs.authority_source->>'kind'`, "=", "trigger-occurrence")
    .where("triggerOccurrences.triggerId", "=", triggerId)
    .executeTakeFirstOrThrow();
}

export function memoryChanges(transaction: Transaction<DatabaseSchema>, since: Date) {
  return changedTasksSubquery(transaction, since, { excludeSystemWorkers: true }).where(
    lineageHasPersonalContext(sql.ref("threads.origin_connection_id")),
  );
}

type LightSchedule = Pick<
  Selectable<DatabaseSchema["triggers"]>,
  "id" | "anchorThreadId" | "currentRevisionId" | "waitingReason"
>;

/**
 * A missing account produces a successful script but no Run. Give a failed
 * model Run a normal retry before backing off. Use only this revision's
 * scheduled attempts on the current computer. Other outcomes break the streak.
 */
async function quietRetryStart(transaction: Transaction<DatabaseSchema>, trigger: LightSchedule) {
  const { id: triggerId, anchorThreadId: workerId } = trigger;
  const recent = transaction
    .selectFrom("triggerOccurrences")
    .select([
      "id",
      "createdAt",
      "startedAt",
      "status",
      "revisionId",
      "environmentId",
      sql<string | null>`event->'source'->>'kind'`.as("sourceKind"),
    ])
    .where("triggerId", "=", triggerId)
    .orderBy("createdAt", "desc")
    .orderBy("id", "desc")
    .limit(2)
    .as("attempt");
  const [last, previous] = await transaction
    .selectFrom(recent)
    .innerJoin("threads", (join) => join.on("threads.id", "=", workerId))
    .leftJoin("threadInputs", (join) =>
      join.on("threadInputs.threadId", "=", workerId).on(
        sql<boolean>`thread_inputs.authority_source->>'kind' = 'trigger-occurrence'
            and thread_inputs.authority_source->>'occurrenceId' = attempt.id`,
      ),
    )
    .leftJoin("runs", "runs.id", "threadInputs.runId")
    .select([
      "attempt.id",
      "attempt.startedAt",
      "threadInputs.messageId",
      "runs.status as outcome",
      sql<boolean>`attempt.revision_id = ${trigger.currentRevisionId}
          and attempt.environment_id = threads.environment_id
          and attempt.source_kind = 'schedule'
          and attempt.status = 'succeeded'`.as("eligible"),
    ])
    .orderBy("attempt.createdAt", "desc")
    .orderBy("attempt.id", "desc")
    .execute();
  if (!last?.eligible || !last.startedAt) return null;
  if (last.messageId === null && trigger.waitingReason !== null) return last.startedAt;
  return last.outcome === "failed" &&
    previous?.eligible &&
    previous.outcome === "failed" &&
    previous.id !== last.id
    ? last.startedAt
    : null;
}

/**
 * A schedule can avoid starting a script just to learn the pass is quiet.
 * Delay repeated quiet retries only at scheduling time. The actual pass
 * still reads from its last completion, including work from failed attempts.
 */
export async function quietLightSchedule(
  transaction: Transaction<DatabaseSchema>,
  trigger: LightSchedule,
  now: Date,
  deferQuietRetries: boolean,
) {
  const { completed } = await memoryPassWakes(transaction, trigger.anchorThreadId, trigger.id);
  const quietSince = async (since: Date) =>
    now >= since &&
    now.getTime() - since.getTime() < lightSourceCheck &&
    !(await memoryChanges(transaction, since).limit(1).executeTakeFirst());
  if (completed && (await quietSince(completed))) return true;
  if (!deferQuietRetries) return false;
  const attempted = await quietRetryStart(transaction, trigger);
  return !!attempted && (!completed || attempted > completed) && quietSince(attempted);
}
