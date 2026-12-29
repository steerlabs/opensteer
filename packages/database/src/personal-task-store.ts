import {
  OpensteerError,
  TaskOrderKeySchema,
  ThreadIdSchema,
  taskWorkIsIdle,
} from "@opensteer/core";
import type { DatabaseSchema } from "./schema.js";
import type { ProviderContextSnapshot, Thread, ThreadId, TaskWork, UserId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { z } from "zod";
import { personalShellSettledTasks } from "@opensteer/protocol/personal-sync";
import type { PersonalMutationTransaction } from "./personal-mutation.js";
import { authorizedSyncState, withPersonalSyncRead } from "./personal-sync-store.js";
import { compactionReturnHints, plainReturnHint } from "./compaction-eligibility.js";
import { sidebarTaskSql } from "./sidebar-task.js";
import {
  threadContinuationIdentitySelection,
  threadPendingRequestsSelection,
  threadProviderSessionSelection,
  threadsFromRows,
  threadStartedByOtherSelection,
  threadVisitSelection,
} from "./thread-row-mappers.js";

import { stoppedBy } from "./connection-liveness.js";
import { readListedTaskWork } from "./task-work.js";
import { outstandingDelegation } from "./work-predicates.js";

export type TaskWindow = "recent" | "active" | "done";

/**
 * Where a window's page ended, in that window's order. The open (`recent`) window reads in list
 * order, as its person arranged it (`compareTaskPlace`); the active window by when work was last
 * asked for, as it is loaded whole; Done by when each task was put there.
 */
export type TaskBoundary =
  | {
      readonly window: "active" | "done";
      readonly at: string;
      readonly id: ThreadId;
    }
  | {
      readonly window: "recent";
      readonly grouped?: boolean;
      readonly pinned: boolean;
      readonly orderKey: string;
      readonly id: ThreadId;
    };

const TaskCursorSchema = z.union([
  z.tuple([z.enum(["active", "done"]), z.iso.datetime(), ThreadIdSchema]),
  z.tuple([
    z.enum(["recent", "grouped", "ungrouped"]),
    z.boolean(),
    TaskOrderKeySchema,
    ThreadIdSchema,
  ]),
]);

/** A page's boundary as the opaque cursor clients send back; short enough for every page reply. */
export function encodeTaskCursor(boundary: TaskBoundary): string {
  const parts =
    boundary.window === "recent"
      ? [
          boundary.grouped === undefined
            ? boundary.window
            : boundary.grouped
              ? "grouped"
              : "ungrouped",
          boundary.pinned,
          boundary.orderKey,
          boundary.id,
        ]
      : [boundary.window, boundary.at, boundary.id];
  return Buffer.from(JSON.stringify(parts)).toString("base64url");
}

/** The boundary a cursor names, refused unless it is one of `window`'s. */
export function decodeTaskCursor(cursor: string, window: TaskWindow): TaskBoundary {
  let parts: z.infer<typeof TaskCursorSchema>;
  try {
    parts = TaskCursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  } catch {
    throw new OpensteerError({ code: "bad_request", message: "Invalid task page cursor." });
  }
  if ((parts.length === 4 ? "recent" : parts[0]) !== window)
    throw new OpensteerError({
      code: "bad_request",
      message: "Task cursor belongs to another window",
    });
  return parts.length === 4
    ? {
        window: "recent",
        ...(parts[0] === "recent" ? {} : { grouped: parts[0] === "grouped" }),
        pinned: parts[1],
        orderKey: parts[2],
        id: parts[3],
      }
    : { window: parts[0], at: parts[1], id: parts[2] };
}

/** Where a page ending at `row` ended, in `window`'s order. */
export function taskBoundaryAt(
  window: TaskWindow,
  row: {
    readonly id: ThreadId;
    readonly cursorAt: string;
    readonly pinned: boolean;
    readonly orderKey: string;
  },
  before?: TaskBoundary,
): TaskBoundary {
  return window === "recent"
    ? {
        window,
        ...(before?.window === "recent" && before.grouped !== undefined
          ? { grouped: before.grouped }
          : {}),
        pinned: row.pinned,
        orderKey: row.orderKey,
        id: row.id,
      }
    : { window, at: row.cursorAt, id: row.id };
}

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
  "failureProviderCode",
  "failurePreview",
  "usageLimitResetAt",
  "limitRecovery",
  "runStartHoldReason",
  "latestRunCompletedAt",
  "markedUnreadAt",
  "snoozedUntil",
  "latestDirectMessageAt",
  "environmentId",
  "harnessInstanceId",
  "originConnectionId",
  "pinned",
  "orderKey",
  "groupId",
  "chat",
] as const;

/** A Run of this thread waits to start and none is executing (the task row's `runQueued`). */
export const threadRunQueued = sql<boolean>`(exists (select 1 from runs where runs.thread_id = threads.id and runs.status = 'queued') and not exists (select 1 from runs where runs.thread_id = threads.id and runs.status in ('starting','running','waiting')))`;

/**
 * The person waits for the Run under way, the one the task's status is of: they wrote in it, or
 * answered it (the task row's `personWaiting`). Nobody waits for what works on its own, nor for
 * work a reply left running.
 */
export const threadPersonWaiting = sql<boolean>`(threads.status in ('running','waiting') and coalesce((select runs.person_waited and runs.phase = 'turn' from runs where runs.thread_id = threads.id and runs.maintenance is null and runs.status in ('queued','starting','running','waiting') order by runs.run_ordinal asc limit 1), false))`;

/** A new message has lifted the task's own pause, but still waits for its agent. */
export const threadQueuedForAgent = sql<string | null>`(case when threads.status = 'idle'
  and not threads.input_queue_paused and threads.origin_connection_id is not null
  and exists (select 1 from thread_inputs where thread_id = threads.id and policy = 'queue'
    and state = 'pending' and authority_source->>'kind' = 'user-session')
  then (select ${stoppedBy} from agent_connections where id = threads.origin_connection_id) end)`;

/** A settled task's latest non-maintenance Run since rewind. Live tasks show their work instead. */
export const threadLatestRunStatus = sql<
  import("@opensteer/core").Run["status"] | null
>`(case when threads.status not in ('running','waiting') then (
    select runs.status from runs
    where runs.thread_id = threads.id and runs.run_ordinal >= threads.rewind_ordinal
      and runs.maintenance is null
    order by runs.run_ordinal desc limit 1
  ) end)`;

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
    .select(threadPersonWaiting.as("personWaiting"))
    .select(threadQueuedForAgent.as("queuedForAgent"))
    .select(threadLatestRunStatus.as("latestRunStatus"))
    .select(threadProviderRetry.as("retry"))
    .where("createdBy", "=", viewerId)
    .where("removedAt", "is", null);
}

/** The viewer's live sidebar tasks: what the shell's task windows and counts are made of. */
function currentSidebarTasks(tx: PersonalMutationTransaction, viewerId: UserId) {
  return currentTasks(tx, viewerId).where(sidebarTaskSql());
}

/**
 * Every open chat is among them, at work or not, so it is loaded however long ago it began: the
 * person goes on in it, and its place is not among the settled tasks.
 */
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
    union
    select threads.id as task_id
    from threads
    where threads.created_by = ${viewerId} and threads.chat and ${sidebarTaskSql()}
      and threads.removed_at is null and threads.done_at is null
      and threads.status <> 'archived'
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
  const ordered = currentSidebarTasks(tx, input.viewerId)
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
    .$if(input.window === "done", (part) => part.where(sql<boolean>`status <> 'archived'`))
    // The shell lists every active task, so the open list beside it is the settled ones.
    .$if(input.window === "recent", (part) =>
      part
        .where(sql<boolean>`status not in ('archived','running','waiting')`)
        .where(
          sql<boolean>`not exists (
          select 1 from delegations d
          where d.parent_thread_id = threads.id and ${outstandingDelegation("d")} offset 0
        )`,
        )
        .where("chat", "=", false),
    )
    .$if(input.window === "recent", (part) =>
      part.orderBy("pinned", "desc").orderBy("orderKey", "asc").orderBy("id", "asc"),
    )
    .$if(input.window !== "recent", (part) => part.orderBy(date, "desc").orderBy("id", "desc"))
    .limit(input.limit);
  const before = input.before;
  if (!before) return ordered;
  if (before.window === "recent")
    // Pinned tasks list first, so a page that ended in Pinned goes on through the rest.
    return ordered
      .$if(before.grouped !== undefined, (q) =>
        q.where("groupId", before.grouped ? "is not" : "is", null),
      )
      .where(
        before.pinned
          ? sql<boolean>`(not pinned or (order_key,id)>(${before.orderKey},${before.id}))`
          : sql<boolean>`(not pinned and (order_key,id)>(${before.orderKey},${before.id}))`,
      );
  return ordered.where(sql<boolean>`(${date},id)<(${before.at}::timestamptz,${before.id})`);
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
    .clearOrderBy()
    .select("id");
  return sql<{ count: string }>`select count(*) from (${ids}) task_window`;
}

async function countTaskWindow(
  tx: PersonalMutationTransaction,
  viewerId: UserId,
  window: TaskWindow,
  candidates: number,
  limit: number,
) {
  // A page asks for one extra row. Count before the byte budget or selected task changes it.
  if (candidates <= limit) return candidates;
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
    readonly before?: TaskBoundary;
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
    const work = await readListedTaskWork(tx, rows);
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
        : {
            totalItems: await countTaskWindow(tx, input.viewerId, input.window, rows.length, limit),
          }),
      nextBefore: hasMore && last ? taskBoundaryAt(input.window, last, input.before) : null,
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
  rows: readonly (Parameters<typeof threadsFromRows>[0][number] & {
    /** Of the active session, when the reader has it: most tasks need no further read then. */
    readonly contextSnapshot?: ProviderContextSnapshot | null;
  })[],
) {
  const hints = new Map(
    rows.map((row) => [
      row.id,
      row.contextSnapshot === undefined
        ? undefined
        : plainReturnHint(row, {
            id: row.providerSessionId,
            contextSnapshot: row.contextSnapshot,
          }),
    ]),
  );
  const asked = await compactionReturnHints(
    tx,
    rows
      .filter((row) => row.providerSessionId !== null && hints.get(row.id) === undefined)
      .map((row) => row.id),
  );
  return new Map(
    threadsFromRows(rows).map((thread) => [
      thread.id,
      { ...thread, returnHint: hints.get(thread.id) ?? asked.get(thread.id) ?? null },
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
  const work = await readListedTaskWork(tx, [
    ...(selected ? [selected] : []),
    ...active,
    ...recent,
  ]);
  const first = selected ? withWork(selected, work) : undefined;
  const tasks = new Map<ThreadId, NonNullable<typeof first>>();
  if (first) tasks.set(first.id, first);
  function add(
    window: TaskWindow,
    rows: readonly (typeof recent)[number][],
    limit: number,
    budget: number,
  ) {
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
      admitted.push(taskBoundaryAt(window, { ...row, cursorAt }));
    }
    return admitted;
  }
  const activeWindow = add("active", active, maxActiveTasks, activeTaskBytes);
  const recentWindow = add("recent", recent, personalShellSettledTasks, recentTaskBytes);
  const visits = tasks.size
    ? await tx
        .selectFrom("threadVisits")
        .select(["threadId", "lastVisitedAt"])
        .where("userId", "=", input.viewerId)
        .where("threadId", "in", [...tasks.keys()])
        .execute()
    : [];
  // Each window's partial index answers a bounded count; a huge history costs a bounded scan.
  const activeCount = await countTaskWindow(
    tx,
    input.viewerId,
    "active",
    active.length,
    maxActiveTasks,
  );
  const settledCount = await countTaskWindow(
    tx,
    input.viewerId,
    "recent",
    recent.length,
    personalShellSettledTasks,
  );
  const recentNextBefore =
    recentWindow.length < recent.length ? (recentWindow.at(-1) ?? null) : null;
  // Each continuation selects its own rows. Only probe a second time if there are members.
  async function continuation(grouped: boolean) {
    if (recentNextBefore?.window !== "recent") return null;
    const before = { ...recentNextBefore, grouped };
    const any = await taskWindowQuery(tx, {
      viewerId: input.viewerId,
      window: "recent",
      limit: 1,
      before,
    })
      .clearSelect()
      .clearOrderBy()
      .select("id")
      .executeTakeFirst();
    return any ? before : null;
  }
  const groupedNextBefore = await continuation(true);
  const ungroupedNextBefore = groupedNextBefore ? await continuation(false) : recentNextBefore;
  return {
    tasks: [...tasks.values()],
    visits,
    active: activeWindow.map(({ id }) => id),
    activeNextBefore: activeWindow.length < active.length ? (activeWindow.at(-1) ?? null) : null,
    recent: recentWindow.map(({ id }) => id),
    recentNextBefore,
    groupedNextBefore,
    ungroupedNextBefore,
    taskCounts: { active: activeCount, open: activeCount + settledCount },
  };
}
