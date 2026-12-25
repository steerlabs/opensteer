import type { CommandId, EnvironmentId, ThreadId, TriggerId } from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { changedTasksSubquery } from "./changed-tasks.js";
import { lineageHasPersonalContext } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { ownAccountSql } from "./task-reader.js";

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
  return changedTasksSubquery(transaction, since, { excludeSystemWorkers: true })
    .where(lineageHasPersonalContext(sql.ref("threads.origin_connection_id")))
    .where(ownAccountSql(sql.ref("threads.harness_instance_id")));
}

/**
 * Nothing is new since the last light pass started, however it ended, and connected sources, which
 * only a model can read, are not due again. Passes that keep failing would otherwise keep a computer
 * awake that sleeps once it is idle; the next one still reads from the last that completed.
 */
export async function quietLightSchedule(
  transaction: Transaction<DatabaseSchema>,
  triggerId: TriggerId,
  now: Date,
) {
  const last = await transaction
    .selectFrom("triggerOccurrences")
    .select("startedAt")
    .where("triggerId", "=", triggerId)
    .where("startedAt", "is not", null)
    .orderBy("startedAt", "desc")
    .limit(1)
    .executeTakeFirst();
  return (
    !!last?.startedAt &&
    now >= last.startedAt &&
    now.getTime() - last.startedAt.getTime() < lightSourceCheck &&
    !(await memoryChanges(transaction, last.startedAt).limit(1).executeTakeFirst())
  );
}

/**
 * The computers these commands may start. A memory pass its schedule started is the Home's own
 * housekeeping: its program, its Run and what that Run started wait in the queue until the computer
 * is awake for something else. A pass the person ran is theirs and starts it, as all other work does.
 */
export async function environmentsToWake(
  database: Kysely<DatabaseSchema>,
  commandIds: readonly CommandId[],
): Promise<EnvironmentId[]> {
  const rows = await database
    .selectFrom("commands")
    .leftJoin("runs", "runs.id", "commands.runId")
    .leftJoin("causalChains", "causalChains.id", "runs.causalChainId")
    .select("commands.environmentId")
    .distinct()
    .where("commands.id", "in", commandIds)
    .where((command) =>
      command.not(
        command.exists(
          command
            .selectFrom("triggerOccurrences as pass")
            .innerJoin("triggers", "triggers.id", "pass.triggerId")
            .select("pass.id")
            .where((eb) =>
              eb.or([
                eb("pass.commandId", "=", eb.ref("commands.id")),
                eb("pass.id", "=", eb.ref("causalChains.rootOccurrenceId")),
              ]),
            )
            .where("triggers.systemRole", "is not", null)
            .where(sql<boolean>`pass.event->'source'->>'kind' = 'schedule'`),
        ),
      ),
    )
    .execute();
  return rows.flatMap(({ environmentId }) => environmentId ?? []);
}
