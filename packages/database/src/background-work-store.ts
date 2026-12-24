import {
  backgroundEndedCause,
  backgroundEndedText,
  backgroundWakeCause,
  OpensteerError,
  type EnvironmentId,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { BackgroundWorkItem } from "@opensteer/protocol";
import { sql, type Kysely, type RawBuilder, type Transaction } from "kysely";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import type { DatabaseSchema } from "./schema.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { jsonValue, lockThreadRow } from "./store-primitives.js";
import { enqueueThreadInputInTransaction } from "./thread-inbox.js";
import type { EnqueueThreadInputRequest } from "./thread-store.js";
import { publishThreadSummary } from "./thread-status.js";

/** What a task left running after a reply, as its computer last said. */
export interface TaskBackgroundWork {
  readonly runnerBootId: string;
  readonly sequence: number;
  readonly items: readonly BackgroundWorkItem[];
  /** Ordered to end. Its computer's next lists say when it has. */
  readonly stopping?: true;
}

export function hasBackgroundWork(thread: string): RawBuilder<boolean> {
  return sql<boolean>`coalesce(jsonb_array_length(${sql.ref(`${thread}.background_work`)} -> 'items'), 0) > 0`;
}

interface FromComputer {
  readonly environmentIds: readonly EnvironmentId[];
  readonly runnerBootId: string;
}

/** Keeps the newest list from a task's own computer. */
export function recordBackgroundWork(
  database: Kysely<DatabaseSchema>,
  computer: FromComputer,
  list: {
    readonly threadId: ThreadId;
    readonly sequence: number;
    readonly items: readonly BackgroundWorkItem[];
  },
): Promise<void> {
  return commitPersonalMutation(database, async (transaction) => {
    const thread = await transaction
      .selectFrom("threads")
      .select(["id", "backgroundWork", "doneAt"])
      .where("id", "=", list.threadId)
      .where("environmentId", "in", computer.environmentIds)
      .where("removedAt", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!thread) return;
    const held = thread.backgroundWork;
    const sameBoot = held?.runnerBootId === computer.runnerBootId;
    if (sameBoot && held.sequence >= list.sequence) return;
    const stopping = sameBoot && held.stopping && list.items.length > 0;
    await transaction
      .updateTable("threads")
      .set({
        backgroundWork: jsonValue<TaskBackgroundWork>({
          runnerBootId: computer.runnerBootId,
          sequence: list.sequence,
          items: list.items,
          ...(stopping ? { stopping } : {}),
        }),
      })
      .where("id", "=", thread.id)
      .execute();
    await publishThreadSummary(transaction, thread.id);
    // A task can become Done just as its last reply leaves something running.
    if (thread.doneAt) await stopBackgroundWorkInTransaction(transaction, [thread.id]);
  });
}

/** Orders an end to everything `threadIds` left running. The Home sends it once this commits. */
export async function stopBackgroundWorkInTransaction(
  transaction: Transaction<DatabaseSchema>,
  threadIds: readonly ThreadId[],
): Promise<void> {
  const stopped = await transaction
    .updateTable("threads")
    .set({ backgroundWork: sql`background_work || '{"stopping": true}'::jsonb` })
    .where("id", "in", threadIds)
    .where(hasBackgroundWork("threads"))
    .where(sql<boolean>`not background_work ? 'stopping'`)
    .returning("id")
    .execute();
  if (!stopped.length) return;
  for (const { id } of stopped) await publishThreadSummary(transaction, id);
  await commitPersonalMutation(transaction, async (_transaction, mutation) => {
    mutation.react({ type: "backgroundWorkStopped" });
  });
}

/** End what a task left running. Recheck the agent and record the result with the stop. */
export function stopBackgroundWork(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly requestedBy: UserId;
    readonly threadId: ThreadId;
    readonly identity?: CommandIdentity | undefined;
  },
): Promise<void> {
  return commitPersonalMutation(database, (transaction) =>
    administrationCommand(transaction, input.identity, async () => {
      await requirePersonalOwner(transaction, input.requestedBy);
      await lockThreadRow(transaction, input.threadId);
      await stopBackgroundWorkInTransaction(transaction, [input.threadId]);
    }),
  );
}

interface TaskReport {
  readonly reportId: string;
  readonly threadId: ThreadId;
  /** The Run that started the work. */
  readonly runId: RunId;
  readonly text: string;
  /** Starts a turn. Otherwise the task reads it with its next message. */
  readonly wakes: boolean;
}

/**
 * Tells a task once what became of work it left running. A repeated report is the same message,
 * and one its task can no longer take (it is Done, or its agent's access ended) is dropped.
 */
export async function recordBackgroundReport(
  database: Kysely<DatabaseSchema>,
  environmentIds: readonly EnvironmentId[],
  report: TaskReport,
): Promise<void> {
  const run = await database
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select([
      "runs.requestedBy",
      sql<boolean>`coalesce(threads.background_work ? 'stopping', false)`.as("stopping"),
    ])
    .where("runs.id", "=", report.runId)
    .where("runs.threadId", "=", report.threadId)
    .where("runs.environmentId", "in", environmentIds)
    .executeTakeFirst();
  // News from what is being stopped is no longer wanted.
  if (!run || (report.wakes && run.stopping)) return;
  await commitPersonalMutation(database, (transaction) =>
    enqueueThreadInputInTransaction(transaction, reportInput(run.requestedBy, report)),
  ).catch((error: unknown) => {
    if (
      !(error instanceof OpensteerError) ||
      !["conflict", "forbidden", "not_found"].includes(error.code)
    )
      throw error;
  });
}

function reportInput(requestedBy: UserId, report: TaskReport) {
  return {
    content: [{ type: "text", text: report.text }],
    idempotencyKey: `background-work:${report.reportId}`,
    policy: report.wakes ? "auto" : "report",
    requestedBy,
    source: {
      kind: "platform",
      cause: report.wakes ? backgroundWakeCause : backgroundEndedCause,
      referenceId: report.reportId,
      sourceRunId: report.runId,
    },
    threadId: report.threadId,
  } as const satisfies EnqueueThreadInputRequest;
}

/**
 * For each of these tasks that has something left running on its computer: what it is told as it
 * goes on at another one. Its last Run there left it. The caller sends it as it moves the task.
 */
export async function leftBehindNotices(
  transaction: Transaction<DatabaseSchema>,
  threadIds: readonly ThreadId[],
): Promise<readonly ReturnType<typeof reportInput>[]> {
  const tasks = await transaction
    .selectFrom("threads")
    .innerJoin("runs", (join) =>
      join
        .onRef("runs.threadId", "=", "threads.id")
        .onRef("runs.environmentId", "=", "threads.environmentId")
        .on("runs.startedAt", "is not", null),
    )
    .distinctOn("threads.id")
    .select(["threads.id", "threads.backgroundWork", "runs.id as runId", "runs.requestedBy"])
    .where("threads.id", "in", threadIds)
    .where(hasBackgroundWork("threads"))
    .orderBy("threads.id")
    .orderBy("runs.runOrdinal", "desc")
    .execute();
  return tasks.map(({ id, backgroundWork, runId, requestedBy }) =>
    reportInput(requestedBy, {
      reportId: `left:${id}:${backgroundWork!.runnerBootId}:${backgroundWork!.sequence}`,
      threadId: id,
      runId,
      text: backgroundEndedText(
        "Left on the computer this task was on before. It may still be running there.",
        backgroundWork!.items,
      ),
      wakes: false,
    }),
  );
}

/**
 * A computer that started again, or was removed (`runnerBootId` null), runs nothing its tasks had
 * left running. Each such task is told once, without starting a turn.
 */
export async function endLostBackgroundWork(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
  runnerBootId: string | null,
): Promise<void> {
  const lost = await database
    .selectFrom("threads")
    .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
    .select(["threads.id", "threads.environmentId", "threads.backgroundWork"])
    .select((eb) =>
      eb
        .selectFrom("runs")
        .select("runs.id")
        .whereRef("runs.threadId", "=", "threads.id")
        .orderBy("runs.runOrdinal", "desc")
        .limit(1)
        .as("runId"),
    )
    .where("executionEnvironments.runnerId", "=", runnerId)
    .where(hasBackgroundWork("threads"))
    .where(
      sql<boolean>`threads.background_work->>'runnerBootId' is distinct from ${runnerBootId}::text`,
    )
    .execute();
  for (const { id, environmentId, backgroundWork, runId } of lost) {
    if (!backgroundWork || !runId) continue;
    // Told before it is forgotten, so a Home that stops between the two tells it again.
    await recordBackgroundReport(database, [environmentId], {
      reportId: `lost:${id}:${backgroundWork.runnerBootId}`,
      threadId: id,
      runId,
      text: backgroundEndedText(
        runnerBootId
          ? "Stopped when Opensteer restarted on this computer."
          : "Stopped because this computer was removed.",
        backgroundWork.items,
      ),
      wakes: false,
    });
    await commitPersonalMutation(database, async (transaction) => {
      const cleared = await transaction
        .updateTable("threads")
        .set({ backgroundWork: null })
        .where("id", "=", id)
        .where(
          sql<boolean>`background_work->>'runnerBootId' = ${backgroundWork.runnerBootId}::text`,
        )
        .returning("id")
        .executeTakeFirst();
      if (cleared) await publishThreadSummary(transaction, id);
    });
  }
}

/** What tasks have running that was ordered to end, on any computer or for one task. */
export async function backgroundWorkToStop(
  database: Kysely<DatabaseSchema>,
  threadId?: ThreadId,
): Promise<
  readonly {
    readonly threadId: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly through: number;
  }[]
> {
  return database
    .selectFrom("threads")
    .select([
      "id as threadId",
      "environmentId",
      sql<number>`(background_work ->> 'sequence')::integer`.as("through"),
    ])
    .where(sql<boolean>`background_work ? 'stopping'`)
    .$if(threadId !== undefined, (query) => query.where("id", "=", threadId!))
    .execute();
}
