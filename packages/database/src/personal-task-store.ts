import { OpensteerError, taskWorkIsIdle } from "@opensteer/core";
import type { DatabaseSchema } from "./schema.js";
import type {
  AgentSessionEndReason,
  AgentSessionId,
  Thread,
  ThreadId,
  TaskWork,
  UserId,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { personalShellSettledTasks } from "@opensteer/protocol/personal-sync";
import type { PersonalMutationTransaction } from "./personal-mutation.js";
import { authorizedSyncState, withPersonalSyncRead } from "./personal-sync-store.js";
import { compactionReturnHints } from "./compaction-eligibility.js";
import { sidebarTaskSql } from "./sidebar-task.js";
import {
  threadContinuationIdentitySelection,
  threadPendingRequestsSelection,
  threadProviderSessionSelection,
  threadsFromRows,
  threadStartedByOtherSelection,
  threadVisitSelection,
} from "./thread-row-mappers.js";

import { readTaskWork } from "./task-work.js";
import { outstandingDelegation } from "./work-predicates.js";

export type TaskWindow = "recent" | "active" | "done";

type TaskBoundary = {
  readonly at: string;
  readonly id: ThreadId;
};

const taskFields = [
  "id",
  "title",
  "icon",
  "color",
  "folder",
  "purpose",
  "askedAt",
  "doneAt",
  "doneReason",
  "status",
  "inputQueuePaused",
  "revision",
  "pendingRequestCount",
  "lastReplyPreview",
  "failureCode",
  "failurePreview",
  "runStartHoldReason",
  "latestRunCompletedAt",
  "latestDirectMessageAt",
  "environmentId",
  "harnessInstanceId",
  "originConnectionId",
] as const;

/** A Run of this thread waits to start and none is executing (the task row's `runQueued`). */
export const threadRunQueued = sql<boolean>`(exists (select 1 from runs where runs.thread_id = threads.id and runs.status = 'queued') and not exists (select 1 from runs where runs.thread_id = threads.id and runs.status in ('starting','running','waiting')))`;

export interface TaskExternalWork {
  readonly sessionId: AgentSessionId;
  readonly status: "active" | "ended";
  readonly endReason: AgentSessionEndReason | null;
  readonly connection: {
    readonly id: string;
    readonly label: string;
    readonly clientName: string;
    readonly redirectUri: string | null;
    readonly clientFingerprint: string | null;
    readonly identityAtConsent: unknown;
  };
}

export const taskExternalWorkSelection = sql<TaskExternalWork | null>`(
  select json_build_object(
    'sessionId', agent_sessions.id,
    'status', agent_sessions.status,
    'endReason', agent_sessions.end_reason,
    'connection', json_build_object(
      'id', agent_connections.id,
      'label', agent_connections.label,
      'clientName', agent_connections.client_name,
      'redirectUri', agent_connections.redirect_uri,
      'clientFingerprint', agent_connections.client_fingerprint,
      'identityAtConsent', agent_connections.identity_at_consent))
  from agent_sessions
  join agent_connections on agent_connections.id = agent_sessions.connection_id
  where agent_sessions.thread_id = threads.id
)`.as("externalWork");

/** Active provider retry on the earliest executing Run, or null (short-circuited for settled tasks). */
export const threadProviderRetry = sql<
  import("@opensteer/core").RunRetry | null
>`(case when threads.status in ('running','waiting') then (select runs.provider_retry from runs where runs.thread_id = threads.id and runs.maintenance is null and runs.finish_intent is null and runs.status in ('starting','running','waiting') and runs.provider_retry is not null order by runs.run_ordinal asc limit 1) else null end)`;

/** The viewer's live Threads, with the fields a task row shows. */
export function currentTasks(tx: PersonalMutationTransaction, viewerId: UserId) {
  return tx
    .selectFrom("threads")
    .select(taskFields)
    .select(threadRunQueued.as("runQueued"))
    .select(taskExternalWorkSelection)
    .select(threadProviderRetry.as("retry"))
    .where("createdBy", "=", viewerId)
    .where("removedAt", "is", null);
}

/** The viewer's live sidebar tasks: what the shell's task windows and counts are made of. */
function currentSidebarTasks(tx: PersonalMutationTransaction, viewerId: UserId) {
  return currentTasks(tx, viewerId).where(sidebarTaskSql());
}

function activeTaskIds(viewerId: UserId) {
  return sql<{ taskId: ThreadId }>`(
    select threads.id as task_id
    from threads
    where threads.created_by = ${viewerId} and ${sidebarTaskSql()}
      and threads.removed_at is null and threads.done_at is null
      and threads.status in ('running','waiting')
    union all
    select threads.id as task_id
    from (
      select distinct d.parent_thread_id
      from delegations d
      where ${outstandingDelegation("d")}
    ) outstanding
    join threads on threads.id = outstanding.parent_thread_id
    where threads.created_by = ${viewerId} and ${sidebarTaskSql()}
      and threads.removed_at is null and threads.done_at is null
      and threads.status not in ('archived','running','waiting')
  )`.as("active_tasks");
}

export function taskWindowQuery(
  tx: PersonalMutationTransaction,
  input: {
    readonly viewerId: UserId;
    readonly window: TaskWindow;
    readonly limit: number;
    readonly before?: TaskBoundary;
  },
) {
  const key = input.window === "done" ? "done_at" : "asked_at";
  const date = sql.ref(key);
  const query = currentSidebarTasks(tx, input.viewerId)
    .select(
      sql<string>`to_char(${date} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        "cursorAt",
      ),
    )
    .$if(input.window === "done", (part) => part.where("doneAt", "is not", null))
    .$if(input.window !== "done", (part) => part.where("doneAt", "is", null))
    .$if(input.window === "active", (part) =>
      part.innerJoin(activeTaskIds(input.viewerId), "active_tasks.taskId", "threads.id"),
    )
    // Active rows also supply the connected agents' live work. Done and settled Tasks page
    // only the person's tasks. Keep the session lookup correlated so it can probe the unique
    // thread_id index as the bounded window reads, without building an anti-join hash table.
    .$if(input.window !== "active", (part) =>
      part.where(
        sql<boolean>`not exists (select 1 from agent_sessions where agent_sessions.thread_id = threads.id offset 0)`,
      ),
    )
    .$if(input.window === "done", (part) => part.where(sql<boolean>`status <> 'archived'`))
    // The shell lists every active task, so the open list beside it is the settled ones.
    .$if(input.window === "recent", (part) =>
      part.where(sql<boolean>`status not in ('archived','running','waiting')`)
        .where(sql<boolean>`not exists (
          select 1 from delegations d
          where d.parent_thread_id = threads.id and ${outstandingDelegation("d")} offset 0
        )`),
    )
    .orderBy(date, "desc")
    .orderBy("id", "desc")
    .limit(input.limit);
  const before = input.before;
  return before
    ? query.where(sql<boolean>`(${date},id)<(${before.at}::timestamptz,${before.id})`)
    : query;
}

function taskWindow(...args: Parameters<typeof taskWindowQuery>) {
  return taskWindowQuery(...args).execute();
}

/** Counting stops here: a window this long is drawn as "10,000+". */
export const taskWindowCountCap = 10_000;

/** A window's length from its partial index, bounded so a long history costs a bounded scan. */
export function countTaskWindowQuery(
  tx: PersonalMutationTransaction,
  viewerId: UserId,
  window: TaskWindow,
) {
  const ids = taskWindowQuery(tx, { viewerId, window, limit: taskWindowCountCap })
    .clearSelect()
    .select("id");
  return sql<{ count: string }>`select count(*) from (${ids}) task_window`;
}

async function countTaskWindow(
  tx: PersonalMutationTransaction,
  viewerId: UserId,
  window: TaskWindow,
) {
  const { rows } = await countTaskWindowQuery(tx, viewerId, window).execute(tx);
  return Number(rows[0]!.count);
}

function withWork<Row extends { readonly id: ThreadId }>(
  row: Row,
  work: ReadonlyMap<ThreadId, TaskWork>,
): Row & { readonly work?: TaskWork } {
  const value = work.get(row.id);
  return value && !taskWorkIsIdle(value) ? { ...row, work: value } : row;
}

export function readPersonalTaskPage(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly viewerId: UserId;
    readonly window: TaskWindow;
    readonly limit?: number;
    readonly before?: TaskBoundary & { readonly window: TaskWindow };
  },
) {
  return withPersonalSyncRead(database, async (tx) => {
    const state = await authorizedSyncState(tx, input.viewerId);
    if (input.before && input.before.window !== input.window) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Task cursor belongs to another window",
      });
    }
    const limit = Math.max(1, Math.min(input.limit ?? 25, 50));
    const rows = await taskWindow(tx, { ...input, limit: limit + 1 });
    const work = await readTaskWork(
      tx,
      rows.map(({ id }) => id),
    );
    const candidates = rows.map((row) => withWork(row, work));
    let bytes = 1024;
    const tasks: typeof candidates = [];
    for (const task of candidates) {
      bytes += Buffer.byteLength(JSON.stringify(task)) + 1;
      if (bytes > 64 * 1024 || tasks.length === limit) break;
      tasks.push(task);
    }
    const last = tasks.at(-1);
    const hasMore = candidates.length > tasks.length;
    return {
      tasks,
      hasMore,
      revision: state.sequence,
      // Counted when a list opens, not again on every continuation.
      ...(input.before
        ? {}
        : { totalItems: await countTaskWindow(tx, input.viewerId, input.window) }),
      nextBefore: hasMore && last ? { at: last.cursorAt, id: last.id, window: input.window } : null,
    };
  });
}

export async function readTaskPageThreads(
  tx: PersonalMutationTransaction,
  viewerId: UserId,
  ids: readonly ThreadId[],
) {
  if (!ids.length) return new Map<ThreadId, Thread>();
  const rows = await tx
    .selectFrom("threads")
    .selectAll("threads")
    .select(taskPageThreadSelections())
    .where("threads.createdBy", "=", viewerId)
    .where("threads.removedAt", "is", null)
    .where("threads.id", "in", ids)
    .execute();
  return taskPageThreadsFromRows(tx, rows);
}

/** The derived columns a task row needs besides its own, selectable or returnable. */
// A function: this module and thread-status import each other, so a constant can be undefined.
export function taskPageThreadSelections() {
  return [
    threadContinuationIdentitySelection,
    threadPendingRequestsSelection,
    threadProviderSessionSelection,
    threadStartedByOtherSelection,
    threadVisitSelection,
  ] as const;
}

export async function taskPageThreadsFromRows(
  tx: PersonalMutationTransaction,
  rows: Parameters<typeof threadsFromRows>[0],
) {
  const returnHints = await compactionReturnHints(
    tx,
    rows.filter((row) => row.providerSessionId !== null).map((row) => row.id),
  );
  return new Map(
    threadsFromRows(rows).map((thread) => [
      thread.id,
      { ...thread, returnHint: returnHints.get(thread.id) ?? null },
    ]),
  );
}

const activeTaskBytes = 48 * 1024;
const recentTaskBytes = 32 * 1024;
const maxActiveTasks = 200;

/** Every running and waiting task, the newest open ones, and counts for the rest. */
export async function readInitialTaskWindows(
  tx: PersonalMutationTransaction,
  input: {
    readonly viewerId: UserId;
    readonly selectedThreadId?: ThreadId;
  },
) {
  // A selected Thread inside a task is not a sidebar task: its own scope serves it.
  const selected = input.selectedThreadId
    ? await currentSidebarTasks(tx, input.viewerId)
        .where("id", "=", input.selectedThreadId)
        .executeTakeFirst()
    : undefined;
  const active = await taskWindow(tx, {
    viewerId: input.viewerId,
    window: "active",
    limit: maxActiveTasks + 1,
  });
  const recent = await taskWindow(tx, {
    viewerId: input.viewerId,
    window: "recent",
    limit: personalShellSettledTasks + 1,
  });
  const work = await readTaskWork(tx, [
    ...(selected ? [selected.id] : []),
    ...active.map(({ id }) => id),
    ...recent.map(({ id }) => id),
  ]);
  const first = selected ? withWork(selected, work) : undefined;
  const tasks = new Map<ThreadId, NonNullable<typeof first>>();
  if (first) tasks.set(first.id, first);
  function add(rows: readonly (typeof recent)[number][], limit: number, budget: number) {
    const admitted: TaskBoundary[] = [];
    let bytes = 0;
    for (const { cursorAt, ...task } of rows.slice(0, limit)) {
      const row = withWork(task, work);
      if (!tasks.has(row.id)) {
        const size = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (bytes + size > budget) break;
        bytes += size;
        tasks.set(row.id, row);
      }
      admitted.push({ at: cursorAt, id: row.id });
    }
    return admitted;
  }
  const activeWindow = add(active, maxActiveTasks, activeTaskBytes);
  const recentWindow = add(recent, personalShellSettledTasks, recentTaskBytes);
  const visits = tasks.size
    ? await tx
        .selectFrom("threadVisits")
        .select(["threadId", "lastVisitedAt"])
        .where("userId", "=", input.viewerId)
        .where("threadId", "in", [...tasks.keys()])
        .execute()
    : [];
  // Each window's partial index answers a bounded count; a huge history costs a bounded scan.
  const activeCount = await countTaskWindow(tx, input.viewerId, "active");
  const settledCount = await countTaskWindow(tx, input.viewerId, "recent");
  return {
    tasks: [...tasks.values()],
    visits,
    active: activeWindow.map(({ id }) => id),
    activeNextBefore: activeWindow.length < active.length ? (activeWindow.at(-1) ?? null) : null,
    recent: recentWindow.map(({ id }) => id),
    recentNextBefore: recentWindow.length < recent.length ? (recentWindow.at(-1) ?? null) : null,
    taskCounts: { active: activeCount, open: activeCount + settledCount },
  };
}
