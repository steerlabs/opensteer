import { publicFork } from "./thread-row-mappers.js";
import { nextExecution, queuedExecutions } from "./thread-inbox.js";
import {
  SequenceSchema,
  contentSaysSomething,
  harnessUsageLimitFailureCode,
  utf8Prefix,
  type ContentPart,
  type MessageId,
  deriveThreadStatus,
  nonTerminalRunStatuses,
  type RunId,
  type ThreadId,
  type ThreadLimitRecovery,
  type TaskWork,
  type ExecutionNodeId,
} from "@opensteer/core";
import { plainTextExcerpt } from "@opensteer/shared/plainTextExcerpt";
import { taskLineMaxLength } from "@opensteer/protocol";
import { sql, type Kysely, type Transaction, type UpdateObject } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import {
  activePersonalMutation,
  commitPersonalMutation,
  type PersonalMutation,
} from "./personal-mutation.js";
import { isOfflineSettlement } from "./personal-transaction.js";
import { refreshLatestRunCompletion, unreadTaskSql } from "./personal-attention-store.js";
import { refreshAssignmentWorkerSummaries } from "./assignment-store.js";
import { jsonValue } from "./store-primitives.js";
import {
  taskPageThreadsFromRows,
  threadLatestRunStatus,
  threadPersonWaiting,
  threadProviderRetry,
  threadRunQueued,
} from "./personal-task-store.js";
import {
  threadPendingRequestsSelection,
  threadStartedByOtherSelection,
  threadVisitSelection,
} from "./thread-row-mappers.js";
import {
  detailThreadValue,
  endedOriginForThread,
  openTaskView,
  taskView,
} from "./personal-snapshot-store.js";
import { publishThreadQueues } from "./personal-queue-view.js";
import { isSidebarTask } from "./sidebar-task.js";
import { readTaskWork } from "./task-work.js";

type Tx = Transaction<DatabaseSchema>;

/** Publishes the task once per commit, after every change this commit makes to it. */
export async function publishThreadSummary(tx: Tx, threadId: ThreadId): Promise<void> {
  if (isOfflineSettlement(tx)) return;
  await commitPersonalMutation(tx, async (_tx, mutation) => mutation.deferSummary(threadId));
}

/** Stamps the summary revision, folding in any task update the caller needs immediately. */
export async function writeThreadSummary(
  tx: Tx,
  threadId: ThreadId,
  changes: UpdateObject<DatabaseSchema, "threads"> = {},
): Promise<{ readonly nextTranscriptPosition: string }> {
  if (isOfflineSettlement(tx))
    return tx
      .updateTable("threads")
      .set(changes)
      .where("id", "=", threadId)
      .returning("nextTranscriptPosition")
      .executeTakeFirstOrThrow();
  return commitPersonalMutation(tx, async (tx, mutation) => {
    mutation.summaryWritten(threadId);
    return tx
      .updateTable("threads")
      .set({ ...changes, revision: mutation.sequence })
      .where("id", "=", threadId)
      .returning("nextTranscriptPosition")
      .executeTakeFirstOrThrow();
  });
}

/** Publishes final summaries, including derived work on ancestors whose rows did not change. */
export async function publishThreadSummaryValues(
  tx: Tx,
  mutation: PersonalMutation,
  summaries: ReadonlySet<ThreadId>,
  work: ReadonlyMap<ThreadId, TaskWork>,
  schema: "current" | "released",
) {
  if (!work.size || isOfflineSettlement(tx)) return;
  const rows = await tx
    .selectFrom("threads")
    .leftJoin("providerSessions as ps", (join) =>
      join.onRef("ps.threadId", "=", "threads.id").on("ps.active", "=", true),
    )
    .selectAll("threads")
    .select([
      "ps.id as providerSessionId",
      "ps.continuationIdentity as continuationIdentity",
      "ps.contextSnapshot",
      threadPendingRequestsSelection,
      threadStartedByOtherSelection,
      threadVisitSelection,
    ])
    .select(threadRunQueued.as("runQueued"))
    .select(threadPersonWaiting.as("personWaiting"))
    // Older migrations publish summaries before 0256 adds the rewind boundary.
    .select((schema === "current" ? threadLatestRunStatus : sql<null>`null`).as("latestRunStatus"))
    .select(threadProviderRetry.as("retry"))
    // Schemas before 0250 have no queued execution choice.
    .select((schema === "current" ? queuedExecutions(tx) : sql<null>`null`).as("queuedExecutions"))
    .where(sql<boolean>`threads.id = any(${[...work.keys()]}::text[])`)
    .orderBy("threads.id")
    .execute();
  const threads = await taskPageThreadsFromRows(
    tx,
    rows.filter((row) => !row.removedAt),
  );
  const origins = new Map<string, Awaited<ReturnType<typeof endedOriginForThread>>>();
  for (const row of rows) {
    const threadId = row.id;
    const threadScope = `thread:${threadId}` as const;
    const view = taskView(row, work.get(threadId));
    const thread = threads.get(threadId);
    if (thread) {
      // Done cancels queued inputs.
      const next = row.doneAt ? null : await nextExecution(tx, row, row.queuedExecutions);
      const origin = row.originConnectionId;
      if (origin !== null && !origins.has(origin))
        origins.set(origin, await endedOriginForThread(tx, row.createdBy, origin));
      mutation.change(
        { scopeKey: threadScope, entityKind: "thread", entityId: threadId, operation: "upsert" },
        () => ({
          ...view,
          thread,
          ...(next ? { nextExecution: next } : {}),
          ...(row.forkedFrom ? { forkedFrom: publicFork(row.forkedFrom) } : {}),
          ...openTaskView(row),
          endedOrigin: origin === null ? null : (origins.get(origin) ?? null),
        }),
      );
    } else if (summaries.has(threadId)) {
      mutation.change({
        scopeKey: threadScope,
        entityKind: "thread",
        entityId: threadId,
        operation: "remove",
      });
    }
    if (isSidebarTask(row) && row.status !== "archived" && !row.removedAt) {
      mutation.change(
        { scopeKey: "shell", entityKind: "task", entityId: threadId, operation: "upsert" },
        () => view,
      );
    } else if (isSidebarTask(row) && summaries.has(threadId)) {
      mutation.change({
        scopeKey: "shell",
        entityKind: "task",
        entityId: threadId,
        operation: "remove",
      });
    }
  }
}

export function replyPreview(content: readonly ContentPart[]) {
  const firstText = content.find((part) => part.type === "text" && /\S/u.test(part.text));
  return firstText?.type === "text"
    ? plainTextExcerpt(utf8Prefix(firstText.text, 16_384), taskLineMaxLength)
    : null;
}

/**
 * Republishes the `thread` value each viewed scope shows, so its viewers see a derived change:
 * a task's own scope through its summary, a node scope with the same value.
 */
export function republishThreads(
  database: Kysely<DatabaseSchema>,
  scopes: readonly (
    | { readonly kind: "thread"; readonly threadId: ThreadId }
    | { readonly kind: "node"; readonly threadId: ThreadId; readonly nodeId: ExecutionNodeId }
  )[],
) {
  return commitPersonalMutation(database, async (tx, mutation) => {
    if (!scopes.length) return;
    const live = await tx
      .selectFrom("threads")
      .select(["id", "createdBy"])
      .where("id", "in", [...new Set(scopes.map(({ threadId }) => threadId))])
      .where("removedAt", "is", null)
      .orderBy("id")
      .execute();
    const work = await readTaskWork(
      tx,
      scopes.flatMap((scope) => (scope.kind === "node" ? [scope.threadId] : [])),
    );
    for (const { id, createdBy } of live) {
      await publishThreadSummary(tx, id);
      const nodes = scopes.flatMap((scope) =>
        scope.kind === "node" && scope.threadId === id ? [scope.nodeId] : [],
      );
      const value = nodes.length
        ? await detailThreadValue(tx, createdBy, id, work.get(id))
        : undefined;
      for (const nodeId of value ? nodes : [])
        mutation.change(
          { scopeKey: `node:${nodeId}`, entityKind: "thread", entityId: id, operation: "upsert" },
          () => ({ ...value!, revision: mutation.sequence }),
        );
    }
  });
}

export async function projectLastReply(
  tx: Tx,
  reply: {
    readonly id: MessageId;
    readonly threadId: ThreadId;
    readonly content: readonly ContentPart[];
  },
): Promise<void> {
  if (!contentSaysSomething(reply.content)) return;
  await tx
    .updateTable("threads")
    .set({ lastReplyMessageId: reply.id, lastReplyPreview: replyPreview(reply.content) })
    .where("id", "=", reply.threadId)
    .execute();
  await publishThreadSummary(tx, reply.threadId);
}

export async function publishRunQueue(tx: Tx, threadId: ThreadId, runId?: RunId) {
  if (isOfflineSettlement(tx)) return;
  await commitPersonalMutation(tx, async (tx, mutation) => {
    mutation.react({ type: "executionCommandsChanged" });
    if (runId)
      await tx
        .updateTable("runs")
        .set({ revision: mutation.sequence })
        .where("id", "=", runId)
        .where("threadId", "=", threadId)
        .execute();
    await publishThreadQueues(tx, threadId);
    // A Run phase change can flip the shell row's `runQueued` without moving the task status.
    mutation.deferSummary(threadId);
  });
}

/**
 * The schedule that stands after a Run failed on a usage limit. A message sent early can meet the
 * limit the person already scheduled around; their schedule then moves to the newer Run.
 */
export function limitRecoveryFor(
  run: { readonly id: RunId; readonly createdAt: Date | null; readonly resetAt: Date | null },
  recovery: ThreadLimitRecovery | null,
): ThreadLimitRecovery | null {
  if (!recovery || recovery.runId === run.id) return recovery;
  const startedAt = run.createdAt?.getTime() ?? Number.POSITIVE_INFINITY;
  return recovery.autoResume &&
    Date.parse(recovery.resetAt) > startedAt &&
    run.resetAt !== null &&
    run.resetAt.getTime() > startedAt
    ? { ...recovery, runId: run.id, resetAt: run.resetAt.toISOString() }
    : null;
}

/** Callers hold the domain locks. Intrinsic summary facts are read from the same commit. */
export async function projectThreadState(
  tx: Tx,
  threadId: ThreadId,
  updatedAt = new Date(),
  force = false,
): Promise<void> {
  if (isOfflineSettlement(tx)) return;
  await commitPersonalMutation(tx, async (tx, mutation) => {
    // The task, whether it counts as unread, its earliest active Run and its last Run: one read.
    const row = await tx
      .selectFrom("threads")
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom("runs")
            .select([
              "runs.status as activeStatus",
              "runs.startHoldReason as activeStartHoldReason",
            ])
            .where("runs.threadId", "=", threadId)
            .where("runs.maintenance", "is", null)
            .where("runs.status", "in", nonTerminalRunStatuses)
            .orderBy("runs.runOrdinal")
            .limit(1)
            .as("active"),
        (join) => join.onTrue(),
      )
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom("runs")
            .select([
              "runs.id as lastId",
              "runs.status as lastStatus",
              "runs.maintenance as lastMaintenance",
              "runs.failure as lastFailure",
              "runs.harnessInstanceId as lastHarnessInstanceId",
              "runs.createdAt as lastCreatedAt",
            ])
            .where("runs.threadId", "=", threadId)
            .whereRef("runs.runOrdinal", ">=", "threads.rewindOrdinal")
            .orderBy("runs.runOrdinal", "desc")
            .limit(1)
            .as("last"),
        (join) => join.onTrue(),
      )
      .select([
        "threads.status",
        "threads.harnessInstanceId",
        "threads.inputQueuePaused",
        "threads.failureCode",
        "threads.failureProviderCode",
        "threads.failurePreview",
        "threads.usageLimitResetAt",
        "threads.limitRecovery",
        "threads.runStartHoldReason",
        "threads.unconfirmedStopRunId",
        "threads.latestRunCompletedAt",
        "active.activeStatus",
        "active.activeStartHoldReason",
        "last.lastId",
        "last.lastStatus",
        "last.lastMaintenance",
        "last.lastFailure",
        "last.lastHarnessInstanceId",
        "last.lastCreatedAt",
        unreadTaskSql.as("unread"),
      ])
      .where("threads.id", "=", threadId)
      .executeTakeFirstOrThrow();
    const before = Number(row.unread ?? false);
    const thread = row;
    const active = row.activeStatus
      ? { status: row.activeStatus, startHoldReason: row.activeStartHoldReason }
      : undefined;
    const last = row.lastStatus
      ? {
          id: row.lastId,
          status: row.lastStatus,
          maintenance: row.lastMaintenance,
          failure: row.lastFailure,
          harnessInstanceId: row.lastHarnessInstanceId,
          createdAt: row.lastCreatedAt,
        }
      : undefined;
    const failed = last?.status === "failed" && last.maintenance === null;
    const status =
      thread.status === "archived"
        ? "archived"
        : deriveThreadStatus({
            earliestActiveRunStatus: active?.status ?? null,
            inputQueuePaused: thread.inputQueuePaused,
            lastRunFailed: failed,
          });
    const failure = last?.failure;
    const failureCode = failed && failure ? failure.code : null;
    const failurePreview =
      failed && failure
        ? plainTextExcerpt(failure.ownerMessage ?? failure.message, taskLineMaxLength)
        : null;
    // A limit belongs to the account that reported it: on another account the task is free to go on.
    const limited =
      failureCode === harnessUsageLimitFailureCode &&
      last?.harnessInstanceId === thread.harnessInstanceId;
    const usageLimitResetAt =
      limited && failure?.usageLimitResetAt ? new Date(failure.usageLimitResetAt) : null;
    const failureProviderCode = (limited && failure?.providerCode) || null;
    // A newer Run keeps the schedule until it ends, for the same limit may stop it too.
    const limitRecovery = limited
      ? limitRecoveryFor(
          { id: last.id!, createdAt: last.createdAt, resetAt: usageLimitResetAt },
          thread.limitRecovery,
        )
      : active
        ? thread.limitRecovery
        : null;
    // A hold shows while its Run is queued; it ends when the Run starts or ends.
    // While an earlier stop is still unconfirmed, dispatch is held before the
    // Runner can reject it, so reflect that hold on the queued Run immediately.
    const runStartHoldReason =
      active?.status === "queued"
        ? (active.startHoldReason ??
          (thread.unconfirmedStopRunId ? "previous-stop-unconfirmed" : null))
        : null;
    const changed =
      status !== thread.status ||
      failureCode !== thread.failureCode ||
      failureProviderCode !== thread.failureProviderCode ||
      failurePreview !== thread.failurePreview ||
      (usageLimitResetAt?.getTime() ?? null) !== (thread.usageLimitResetAt?.getTime() ?? null) ||
      limitRecovery !== thread.limitRecovery ||
      runStartHoldReason !== thread.runStartHoldReason;
    if (changed || force) {
      await tx
        .updateTable("threads")
        .set({
          status,
          ...(status === "failed" && thread.status !== "failed" ? { snoozedUntil: null } : {}),
          failureCode,
          failureProviderCode,
          failurePreview,
          usageLimitResetAt,
          limitRecovery: limitRecovery && jsonValue(limitRecovery),
          runStartHoldReason,
          ...(last?.maintenance ? {} : { updatedAt }),
        })
        .where("id", "=", threadId)
        .execute();
    }
    // Status never moves to or from archived here, so unread can only follow the completion.
    const current = (await refreshLatestRunCompletion(tx, mutation, threadId, before, true)) ?? {
      latestRunCompletedAt: thread.latestRunCompletedAt,
    };
    if (
      changed ||
      force ||
      current.latestRunCompletedAt?.getTime() !== thread.latestRunCompletedAt?.getTime()
    )
      await publishThreadSummary(tx, threadId);
    if (status !== thread.status) {
      mutation.subtreeWorkChanged(threadId);
      await refreshAssignmentWorkerSummaries(tx, threadId);
    }
  });
}

export async function threadMutationHead(tx: Tx, threadId: ThreadId) {
  // A summary this commit has yet to write already belongs to its head.
  const mutation = activePersonalMutation(tx);
  if (mutation?.summaryPending(threadId)) return SequenceSchema.parse(mutation.sequence);
  const state = await tx
    .selectFrom("clientSyncState")
    .select(
      sql<string>`greatest(sequence, (select revision from threads where id = ${threadId}))`.as(
        "sequence",
      ),
    )
    .limit(1)
    .executeTakeFirstOrThrow();
  return SequenceSchema.parse(state.sequence);
}
