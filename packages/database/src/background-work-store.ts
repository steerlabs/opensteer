import {
  backgroundAgentLostText,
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
import { environmentAgentsOff } from "./device-store.js";
import { executionEnvironmentAdmitted, homeWorkWaiting } from "./resource-access.js";
import { jsonValue, lockThreadRow } from "./store-primitives.js";
import { enqueueThreadInputInTransaction } from "./thread-inbox.js";
import type { EnqueueThreadInputRequest } from "./thread-store.js";
import { publishThreadSummary } from "./thread-status.js";

/** What a task left running after a reply, as its computer last said. */
export interface TaskBackgroundWork {
  readonly runnerBootId: string;
  readonly sequence: number;
  readonly items: readonly BackgroundWorkItem[];
  /** Since when, without a break, something has been in its lists. */
  readonly since?: string | undefined;
  /**
   * Ordered to end, and why. Its computer's next lists say when it has. Kept until something new
   * runs: the news of what ended can come after the list.
   */
  readonly stopping?: true | typeof agentLost;
}

/** An agent that worked in the task lost some or all of its access. */
export const agentLost = "agent-lost";

/** An order to one computer to end what a task has in its lists up to `through`. */
export interface BackgroundWorkStop {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly through: number;
}

const listedThrough = sql<number>`(background_work ->> 'sequence')::integer`.as("through");

export function hasBackgroundWork(thread: string): RawBuilder<boolean> {
  return sql<boolean>`coalesce(jsonb_array_length(${sql.ref(`${thread}.background_work`)} -> 'items'), 0) > 0`;
}

/** What ends with a computer: the owner's tasks at work there, and what tasks left running. */
export async function runningOnComputer(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  environmentId: EnvironmentId,
): Promise<{ title: string; working: boolean; programs: string[] }[]> {
  const rows = await database
    .selectFrom("threads")
    .select(["title", "status", "backgroundWork"])
    .where("environmentId", "=", environmentId)
    .where("createdBy", "=", ownerId)
    .where("removedAt", "is", null)
    .where((eb) =>
      eb.or([eb("status", "in", ["running", "waiting"]), hasBackgroundWork("threads")]),
    )
    .orderBy("updatedAt", "desc")
    .orderBy("id")
    .execute();
  return rows.map(({ title, status, backgroundWork }) => ({
    title,
    working: status === "running" || status === "waiting",
    programs: (backgroundWork?.items ?? []).map(({ label }) => label),
  }));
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
    const goesOn = sameBoot && held.items.length > 0;
    const stopping = goesOn || (sameBoot && !list.items.length) ? held.stopping : undefined;
    await transaction
      .updateTable("threads")
      .set({
        backgroundWork: jsonValue<TaskBackgroundWork>({
          runnerBootId: computer.runnerBootId,
          sequence: list.sequence,
          items: list.items,
          since: goesOn ? held.since : new Date().toISOString(),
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

/**
 * Whether what a task left running may go on there: the task still works on that computer, and
 * agents may work there. What an agent's own loss of access ends is ordered as it happens
 * (`stopBackgroundWorkOfAgent`).
 */
export async function backgroundWorkStands(
  database: Kysely<DatabaseSchema>,
  environmentIds: readonly EnvironmentId[],
  threadId: ThreadId,
): Promise<boolean> {
  const thread = await database
    .selectFrom("threads")
    .select(["backgroundWork", "doneAt", "environmentId", "followsMainComputer"])
    .select([
      environmentAgentsOff(sql.ref("threads.environmentId")).as("agentsOff"),
      executionEnvironmentAdmitted(
        sql.ref("threads.environmentId"),
        sql.ref("threads.createdBy"),
      ).as("admitted"),
    ])
    .where("id", "=", threadId)
    .where("removedAt", "is", null)
    .executeTakeFirst();
  // Its computer still lists what was ordered to end, so it has not heard of that.
  if (!thread || thread.doneAt || thread.backgroundWork?.stopping) return false;
  // While the main computer changes, nobody can say yet. It is asked again with the next list.
  const waiting = await homeWorkWaiting(database);
  if (thread.followsMainComputer || waiting?.standing === "moving" || waiting?.standing === "moved")
    return true;
  return thread.admitted && !thread.agentsOff && environmentIds.includes(thread.environmentId);
}

/** Orders an end to all left work that may not go on (`backgroundWorkStands`), as access ends. */
export async function endUnfoundedBackgroundWork(database: Kysely<DatabaseSchema>): Promise<void> {
  const tasks = await database
    .selectFrom("threads")
    .select(["id", "environmentId"])
    .where(hasBackgroundWork("threads"))
    .where(sql<boolean>`not background_work ? 'stopping'`)
    .orderBy("id")
    .execute();
  for (const { id, environmentId } of tasks) {
    if (await backgroundWorkStands(database, [environmentId], id)) continue;
    await commitPersonalMutation(database, async (transaction) => {
      await lockThreadRow(transaction, id);
      await stopBackgroundWorkInTransaction(transaction, [id]);
    });
  }
}

/**
 * Whether a restore signed agent `f` out, or the agent whose plugin it is. Nobody asked for an end
 * then, so what it set up goes on.
 */
export const signedOutByRestore = sql<boolean>`exists (
    select 1 from agent_connections c left join agent_connections p on p.id = c.parent_connection_id
    where c.id = f.id and 'restored' in (c.revoked_cause, p.revoked_cause))`;

/**
 * Whether what task `t` has running can be agent `f`'s, who made it or worked in it and lost some
 * or all of its access. What runs there since a later time than that loss, and than the end of
 * the Runs it still had there, is not.
 */
export const leftByAgent = sql<boolean>`(t.removed_at is null and ${hasBackgroundWork("t")}
  and not ${signedOutByRestore}
  and (t.origin_connection_id = f.id or exists (
    select 1 from runs r where r.thread_id = t.id and r.connection_id = f.id))
  and coalesce((t.background_work->>'since')::timestamptz, '-infinity') <= greatest(
    coalesce(f.cleanup_requested_at, f.revoked_at, f.expires_at),
    (select max(a.terminal_evidence_at) from run_attempts a join runs r on r.id = a.run_id
      where r.thread_id = t.id and r.connection_id = f.id
        and r.created_at <= f.cleanup_requested_at)))`;

/**
 * An agent lost some or all of its access: orders an end to everything `leftByAgent`, whoever
 * started it. Whether anything was found: until the computers list none of it, that agent has not
 * ended (`connectionAttempts`).
 */
export async function stopBackgroundWorkOfAgent(
  transaction: Transaction<DatabaseSchema>,
  connectionId: string,
): Promise<boolean> {
  const { rows } = await sql<{ readonly id: ThreadId }>`
    select t.id from threads t join agent_connections f on f.id = ${connectionId}
    where ${leftByAgent} order by t.id for no key update of t`.execute(transaction);
  const ids = rows.map(({ id }) => id);
  if (ids.length) await stopBackgroundWorkInTransaction(transaction, ids, agentLost);
  return ids.length > 0;
}

/**
 * Orders an end to what these tasks left running on the computer they are about to leave. Their
 * rows name the next one from then on, so the order goes along with the commit. If that computer
 * does not hear it, its next list is answered with the same.
 */
export async function stopLeftBehindInTransaction(
  transaction: Transaction<DatabaseSchema>,
  threadIds: readonly ThreadId[],
): Promise<void> {
  const left = await transaction
    .selectFrom("threads")
    .select(["id as threadId", "environmentId", listedThrough])
    .where("id", "in", threadIds)
    .where(hasBackgroundWork("threads"))
    .orderBy("id")
    .execute();
  if (!left.length) return;
  await commitPersonalMutation(transaction, async (_transaction, mutation) => {
    mutation.react({ type: "backgroundWorkStopped", left });
  });
}

/** Orders an end to everything `threadIds` left running. The Home sends it once this commits. */
export async function stopBackgroundWorkInTransaction(
  transaction: Transaction<DatabaseSchema>,
  threadIds: readonly ThreadId[],
  stopping: NonNullable<TaskBackgroundWork["stopping"]> = true,
): Promise<void> {
  const stopped = await transaction
    .updateTable("threads")
    .set({ backgroundWork: sql`background_work || ${jsonValue({ stopping })}` })
    .where("id", "in", threadIds)
    .where(hasBackgroundWork("threads"))
    // That an agent lost its access also goes over the person's Stop: its own end waits for it.
    .where(
      stopping === agentLost
        ? sql<boolean>`background_work ->> 'stopping' is distinct from ${agentLost}`
        : sql<boolean>`not background_work ? 'stopping'`,
    )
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
      sql<string | null>`threads.background_work ->> 'stopping'`.as("stopping"),
      hasBackgroundWork("threads").as("listed"),
    ])
    .where("runs.id", "=", report.runId)
    .where("runs.threadId", "=", report.threadId)
    .where("runs.environmentId", "in", environmentIds)
    .executeTakeFirst();
  // News from what is being stopped is no longer wanted.
  if (!run || (report.wakes && run.stopping && run.listed)) return;
  const input = reportInput(run.requestedBy, report);
  // Why an agent's work ended only the Home knows. It says so itself: that agent's Run may not.
  const { sourceRunId: _, ...source } = input.source;
  const text = report.text.replace(/^Stopped(?: with the task)?\./u, backgroundAgentLostText);
  const told: EnqueueThreadInputRequest =
    run.stopping === agentLost && !report.wakes
      ? { ...input, content: [{ type: "text", text }], source }
      : input;
  await commitPersonalMutation(database, (transaction) =>
    enqueueThreadInputInTransaction(transaction, told),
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
        "Left on the computer this task was on before. It ends there now, or once that computer is connected again.",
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
): Promise<readonly BackgroundWorkStop[]> {
  return database
    .selectFrom("threads")
    .select(["id as threadId", "environmentId", listedThrough])
    .where(sql<boolean>`background_work ? 'stopping' and ${hasBackgroundWork("threads")}`)
    .$if(threadId !== undefined, (query) => query.where("id", "=", threadId!))
    .execute();
}
