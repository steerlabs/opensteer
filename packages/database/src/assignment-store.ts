import { isOfflineSettlement, personalTransactionDatabase } from "./personal-transaction.js";
import { commitPersonalMutation, markDelegationTaskWorkChanged } from "./personal-mutation.js";
import { publishThreadCard } from "./message-visibility.js";
import { transcriptPreview } from "./transcript-store.js";
import { refreshInputQueue } from "./waiting-inputs.js";
import { assignmentWasCancelled } from "./execution-authority.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { persistRunnerControlCommand } from "./command-store.js";
import { connectionRequests } from "./request-agent-response.js";
import type { ThreadCallerAuthority } from "./thread-caller.js";

import { revokeRunGrants, type RevokedRunGrant } from "./run-grants.js";
import {
  AssignmentSummarySchema,
  ModelSelectionSchema,
  OpensteerError,
  assignmentResultMaxBytes,
  createId,
  nonTerminalRunStatuses,
  runTerminationUnprovenCode,
  utf8Prefix,
  type AssignmentId,
  type AssignmentSummary,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import type { CommandRow, DatabaseSchema, DelegationTable, RunRow } from "./schema.js";
import {
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  lockThreadRow,
  principalIdForUser,
  type ChannelLinks,
} from "./store-primitives.js";
import { isDeepStrictEqual } from "node:util";
import { cancelPending } from "./request-store.js";
import { failureSummary, finalizeRunTransaction } from "./run-finalization.js";
import { lockRunProjectionRows, lockThreadProviderSession } from "./run-projection-locks.js";
import { runAnswers, runReply } from "./run-reply.js";
import {
  outstandingDelegation,
  reachableDelegation,
  runHoldsCompletion,
} from "./work-predicates.js";
const assignmentResultPreviewMaxBytes = 8 * 1_024;
const noFinalReplyNote =
  "The task ended without a final reply. The last it wrote, while it worked:";
const truncatedReplyNote = "\n\n[Reply truncated. The full reply is in the task.]";
interface AssignmentSummaryOptions {
  readonly connectionAuthority?: Extract<ThreadCallerAuthority, { kind: "connection" }>;
  readonly ownerVerified?: boolean;
  readonly scope?: "everything" | "selected";
}

function buildAssignmentSummary(
  row: Selectable<DelegationTable>,
  worker: {
    readonly environmentId: string;
    readonly id: ThreadId;
    readonly title: string;
    readonly icon: string | null;
    readonly color: string | null;
    readonly status: string;
    readonly pendingRequestCount: number;
  },
  currentRun: {
    readonly id: RunId;
    readonly status: string;
    readonly modelSelection: unknown;
  },
  parentRun: { readonly modelSelection: unknown } | null,
): AssignmentSummary {
  const workerModel = ModelSelectionSchema.parse(currentRun.modelSelection);
  const assigningModel =
    parentRun === null ? null : ModelSelectionSchema.parse(parentRun.modelSelection);
  return AssignmentSummarySchema.parse({
    createdAt: row.createdAt.toISOString(),
    currentRunId: currentRun.id,
    currentRunStatus: currentRun.status,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    id: row.id,
    initialRunId: row.childRunId,
    modelLabel:
      assigningModel !== null &&
      workerModel.providerId === assigningModel.providerId &&
      workerModel.modelId === assigningModel.modelId
        ? null
        : workerModel.modelId,
    objectivePreview: row.objective,
    origin: row.origin,
    parentThreadId: row.parentThreadId,
    resultPreview:
      row.resultText === null ? null : utf8Prefix(row.resultText, assignmentResultPreviewMaxBytes),
    returnStatus: row.resultStatus,
    revision: Number(row.revision),
    status: row.status,
    updatedAt: row.updatedAt.toISOString(),
    workerThread: {
      environmentId: worker.environmentId,
      id: worker.id,
      pendingRequests: worker.pendingRequestCount,
      status: worker.status,
      title: worker.title,
      icon: worker.icon,
      color: worker.color,
    },
  });
}

export async function assignmentSummariesInTransaction(
  transaction: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  rows: readonly Selectable<DelegationTable>[],
  options?: AssignmentSummaryOptions,
): Promise<AssignmentSummary[]> {
  if (rows.length === 0) return [];
  const childThreadIds = [...new Set(rows.map((row) => row.childThreadId))];
  const assignmentIds = [...new Set(rows.map((row) => row.id))];
  const parentRunIds = [
    ...new Set(rows.map((row) => row.parentRunId).filter((id): id is RunId => id !== null)),
  ];
  const visibleRequests = options?.connectionAuthority
    ? await connectionRequests(
        transaction as Transaction<DatabaseSchema>,
        options.connectionAuthority,
        {
          ownerVerified: options.ownerVerified ?? true,
          ...(options.scope ? { scope: options.scope } : {}),
        },
      )
    : undefined;
  const [workers, currentRuns, parentRuns] = await Promise.all([
    transaction
      .selectFrom("threads")
      .select([
        "environmentId",
        "id",
        "title",
        "icon",
        "color",
        "status",
        ...(visibleRequests
          ? [
              sql<number>`(
                select count(*)::int from (${visibleRequests}) as visible_requests
                where visible_requests.originating_thread_id = threads.id
                  and visible_requests.status = 'pending'
              )`.as("pendingRequestCount"),
            ]
          : (["pendingRequestCount"] as const)),
      ])
      .where("id", "in", childThreadIds)
      .execute(),
    transaction
      .selectFrom("runs")
      .distinctOn("assignmentId")
      .select(["assignmentId", "id", "status", "modelSelection"])
      .where("assignmentId", "in", assignmentIds)
      .orderBy("assignmentId")
      .orderBy("runOrdinal", "desc")
      .execute(),
    parentRunIds.length === 0
      ? Promise.resolve([])
      : transaction
          .selectFrom("runs")
          .select(["id", "modelSelection"])
          .where("id", "in", parentRunIds)
          .execute(),
  ]);
  const workersById = new Map(workers.map((worker) => [worker.id, worker]));
  const currentRunsByAssignment = new Map(
    currentRuns
      .filter(
        (run): run is typeof run & { assignmentId: AssignmentId } => run.assignmentId !== null,
      )
      .map((run) => [run.assignmentId, run]),
  );
  const parentRunsById = new Map(parentRuns.map((run) => [run.id, run]));
  return rows.map((row) => {
    const worker = workersById.get(row.childThreadId);
    if (!worker) throw new Error(`Worker thread not found for assignment ${row.id}`);
    const currentRun = currentRunsByAssignment.get(row.id);
    if (!currentRun) throw new Error(`Current run not found for assignment ${row.id}`);
    const parentRun =
      row.parentRunId === null ? null : (parentRunsById.get(row.parentRunId) ?? null);
    if (row.parentRunId !== null && !parentRun)
      throw new Error(`Parent run not found for assignment ${row.id}`);
    return buildAssignmentSummary(row, worker, currentRun, parentRun);
  });
}

export async function assignmentSummaryInTransaction(
  transaction: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  row: Selectable<DelegationTable>,
  options?: AssignmentSummaryOptions,
): Promise<AssignmentSummary> {
  const [summary] = await assignmentSummariesInTransaction(transaction, [row], options);
  return summary!;
}

type AssignmentReturnWake = (assignmentId: AssignmentId) => void | Promise<void>;
const assignmentReturnWakes = new WeakMap<Kysely<DatabaseSchema>, AssignmentReturnWake>();

export function installAssignmentReturnWake(
  database: Kysely<DatabaseSchema>,
  wake: AssignmentReturnWake,
) {
  assignmentReturnWakes.set(database, wake);
  return () => {
    if (assignmentReturnWakes.get(database) === wake) assignmentReturnWakes.delete(database);
  };
}

/**
 * Wakes the return owner when this commit lands, for a finished Assignment
 * whose result is still pending: the moment something that held it lets go.
 */
export function wakeAssignmentReturnOnCommit(
  tx: Transaction<DatabaseSchema>,
  mutation: { reaction(callback: () => void | Promise<void>): void },
  row: Pick<Selectable<DelegationTable>, "id" | "status" | "resultStatus">,
): void {
  if (row.status === "open" || row.resultStatus !== "pending") return;
  const database = personalTransactionDatabase(tx);
  const wake = database && assignmentReturnWakes.get(database);
  if (wake) mutation.reaction(() => wake(row.id));
}

export async function publishAssignmentSummaries(
  tx: Transaction<DatabaseSchema>,
  row: Selectable<DelegationTable>,
  wakeReturn = false,
): Promise<void> {
  if (isOfflineSettlement(tx)) return;
  await commitPersonalMutation(tx, async (tx, mutation) => {
    const assignment = await assignmentSummaryInTransaction(tx, row);
    const bounded = {
      ...assignment,
      objectivePreview: utf8Prefix(assignment.objectivePreview, 320),
      resultPreview:
        assignment.resultPreview === null ? null : utf8Prefix(assignment.resultPreview, 320),
      workerThread: {
        ...assignment.workerThread,
        title: utf8Prefix(assignment.workerThread.title, 192),
      },
    };
    const view = transcriptPreview({
      title: assignment.workerThread.title,
      status: assignment.status,
      preview: assignment.resultPreview ?? assignment.objectivePreview,
      assignment: bounded,
    });
    await publishThreadCard(tx, mutation, {
      id: `assignment:${row.id}`,
      threadId: row.childThreadId,
      runId: null,
      kind: "assignment",
      delegationId: row.id,
      createdAt: row.createdAt,
      view,
    });
    if (row.parentThreadId) {
      if (row.status !== "open" && row.resultStatus === "delivered") {
        await publishThreadCard(tx, mutation, {
          id: `delegation:${row.id}`,
          threadId: row.parentThreadId,
          runId: row.parentRunId,
          kind: "delegation",
          delegationId: row.id,
          createdAt: row.finishedAt ?? row.updatedAt,
          view,
        });
      }
      mutation.change(
        {
          scopeKey: `thread:${row.parentThreadId}`,
          entityKind: "assignment",
          entityId: row.id,
          operation: "upsert",
        },
        () => bounded,
      );
    }
    if (wakeReturn && row.status !== "open" && row.resultStatus === "pending") {
      const database = personalTransactionDatabase(tx);
      const wake = database && assignmentReturnWakes.get(database);
      if (wake) mutation.reaction(() => wake(row.id));
    }
  });
}

export async function lockThreadNameDestinations(
  tx: Transaction<DatabaseSchema>,
  threadId: ThreadId,
): Promise<ThreadId | null> {
  const worker = await tx
    .selectFrom("threads")
    .select("id")
    .where("id", "=", threadId)
    .where("removedAt", "is", null)
    .executeTakeFirst();
  return worker?.id ?? null;
}

async function touchAssignment(tx: Transaction<DatabaseSchema>, assignmentId: AssignmentId) {
  const row = await tx
    .updateTable("delegations")
    .set((eb) => ({ revision: eb("revision", "+", 1), updatedAt: new Date() }))
    .where("id", "=", assignmentId)
    .returningAll()
    .executeTakeFirstOrThrow();
  await publishAssignmentSummaries(tx, row);
}

export async function refreshAssignmentWorkerSummaries(
  tx: Transaction<DatabaseSchema>,
  threadId: ThreadId,
): Promise<void> {
  const assignments = await tx
    .selectFrom("delegations")
    .select("id")
    .where("childThreadId", "=", threadId)
    .where("status", "=", "open")
    .orderBy("id")
    .limit(128)
    .forNoKeyUpdate()
    .execute();
  for (const { id } of assignments)
    if (!(await settleIdleAssignment(tx, id))) await touchAssignment(tx, id);
}

/** A Run's progress changes what its Assignment's card shows. */
export async function assignmentActivityEventsForRun(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<void> {
  const run = await transaction
    .selectFrom("runs")
    .select("assignmentId")
    .where("id", "=", runId)
    .executeTakeFirst();
  if (run?.assignmentId) await touchAssignment(transaction, run.assignmentId);
}

/** An unawaited command can end the Assignment while its Run can still take turns. */
export async function assignmentAcceptsRunWork(
  database: Kysely<DatabaseSchema>,
  source: {
    readonly assignmentId: AssignmentId;
    readonly assignmentStatus: DelegationTable["status"];
    readonly resultRunId: RunId | null;
    readonly runId: RunId;
    readonly runStatus: RunRow["status"];
  },
): Promise<boolean> {
  return (
    (source.assignmentStatus === "open" ||
      (source.assignmentStatus === "completed" &&
        source.resultRunId === source.runId &&
        nonTerminalRunStatuses.some((status) => status === source.runStatus))) &&
    !(await assignmentWasCancelled(database, source.assignmentId))
  );
}

/** Order new work against cancellation, which locks the Assignment before draining its tree. */
export async function runAssignmentAcceptsWork(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<boolean> {
  const source = await transaction
    .selectFrom("runs")
    .innerJoin("delegations", "delegations.id", "runs.assignmentId")
    .select([
      "delegations.id as assignmentId",
      "delegations.status as assignmentStatus",
      "delegations.resultRunId",
      "runs.id as runId",
      "runs.status as runStatus",
    ])
    .where("runs.id", "=", runId)
    .forShare("delegations")
    .executeTakeFirst();
  return !source || (await assignmentAcceptsRunWork(transaction, source));
}
export const assignmentClosedToRequestsMessage =
  "This task is no longer open, so it cannot ask for anything new";

/**
 * Work that will start another Run of this Assignment, or whose outcome must
 * reach it first. Reports never start work, and an explicitly cancelled child's return is
 * a report, so neither holds the Assignment open.
 */
export async function threadOrAssignmentHasPendingWork(
  transaction: Transaction<DatabaseSchema>,
  scope:
    | {
        readonly assignmentId: AssignmentId;
      }
    | {
        readonly threadId: ThreadId;
      },
): Promise<boolean> {
  const [request, input, child, run] = await Promise.all([
    transaction
      .selectFrom("requests")
      .leftJoin("runs", "runs.id", "requests.originatingRunId")
      .leftJoin("requestContinuations", "requestContinuations.requestId", "requests.id")
      .select("requests.id")
      .where(
        "assignmentId" in scope ? "runs.assignmentId" : "requests.originatingThreadId",
        "=",
        "assignmentId" in scope ? scope.assignmentId : scope.threadId,
      )
      .where((expression) =>
        expression.or([
          expression("requests.status", "=", "pending"),
          // Resolved, but the continuation that resumes the work is not queued yet.
          expression("requestContinuations.status", "=", "waiting"),
        ]),
      )
      .limit(1)
      .executeTakeFirst(),
    transaction
      .selectFrom("threadInputs")
      .select("messageId")
      .where(
        "assignmentId" in scope ? "assignmentId" : "threadId",
        "=",
        "assignmentId" in scope ? scope.assignmentId : scope.threadId,
      )
      .where("state", "in", ["pending", "claimed"])
      .where("policy", "<>", "report")
      .limit(1)
      .executeTakeFirst(),
    transaction
      .selectFrom("delegations")
      .select("id")
      .where(
        "assignmentId" in scope ? "parentAssignmentId" : "parentThreadId",
        "=",
        "assignmentId" in scope ? scope.assignmentId : scope.threadId,
      )
      .where(outstandingDelegation())
      .limit(1)
      .executeTakeFirst(),
    transaction
      .selectFrom("runs")
      .select("id")
      .where(
        "assignmentId" in scope ? "assignmentId" : "threadId",
        "=",
        "assignmentId" in scope ? scope.assignmentId : scope.threadId,
      )
      .where("status", "in", nonTerminalRunStatuses)
      // A Run whose only work left is commands nobody awaits no longer holds completion.
      .where(runHoldsCompletion())
      .limit(1)
      .executeTakeFirst(),
  ]);
  const served =
    "threadId" in scope
      ? await transaction
          .selectFrom("delegations")
          .select("id")
          .where("childThreadId", "=", scope.threadId)
          .where("status", "=", "open")
          .limit(1)
          .executeTakeFirst()
      : undefined;
  return (
    served !== undefined ||
    request !== undefined ||
    input !== undefined ||
    child !== undefined ||
    run !== undefined
  );
}
function boundedResult(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= assignmentResultMaxBytes) return text;
  const budget = assignmentResultMaxBytes - Buffer.byteLength(truncatedReplyNote, "utf8");
  return `${utf8Prefix(text, budget)}${truncatedReplyNote}`;
}

/**
 * Joins multiple retained answers while reserving budget for the final answer so a long earlier
 * draft can never push the closing answer past `assignmentResultMaxBytes`.
 */
function boundedAnswers(parts: readonly string[]): string {
  if (parts.length <= 1) return boundedResult(parts[0] ?? "");
  const joined = parts.join("\n\n");
  if (Buffer.byteLength(joined, "utf8") <= assignmentResultMaxBytes) return joined;
  const tail = parts.at(-1)!;
  const head = parts.slice(0, -1).join("\n\n");
  const headBytes = Buffer.byteLength(head, "utf8");
  const tailBytes = Buffer.byteLength(tail, "utf8");
  const noteBytes = Buffer.byteLength(truncatedReplyNote, "utf8");
  const plainSeparator = "\n\n";
  const plainSeparatorBytes = Buffer.byteLength(plainSeparator, "utf8");
  const truncatedSeparator = `\n\n${truncatedReplyNote.trimStart()}\n\n`;
  const truncatedSeparatorBytes = Buffer.byteLength(truncatedSeparator, "utf8");
  const halfBudget = Math.floor(assignmentResultMaxBytes / 2);

  // If the earlier answers fit alongside at least half the budget, keep them intact and only
  // truncate the final answer to fill the remaining space.
  if (headBytes + plainSeparatorBytes + halfBudget <= assignmentResultMaxBytes) {
    const tailBudget = assignmentResultMaxBytes - headBytes - plainSeparatorBytes;
    const keptTail =
      tailBytes <= tailBudget
        ? tail
        : `${utf8Prefix(tail, tailBudget - noteBytes)}${truncatedReplyNote}`;
    return `${head}${plainSeparator}${keptTail}`;
  }

  // Otherwise reserve space for the final answer (up to half budget) and truncate earlier answers.
  const keptTail =
    tailBytes <= halfBudget
      ? tail
      : `${utf8Prefix(tail, halfBudget - noteBytes)}${truncatedReplyNote}`;
  const headBudget =
    assignmentResultMaxBytes - truncatedSeparatorBytes - Buffer.byteLength(keptTail, "utf8");
  if (headBudget <= 0) return boundedResult(tail);
  return `${utf8Prefix(head, headBudget)}${truncatedSeparator}${keptTail}`;
}

/**
 * The text a Run returns to its assigner. Completed Runs join every retained answer in their
 * final stretch so Stop-hook or housekeeping sign-offs never hide the real deliverable; failed
 * Runs keep only the last reply before the error.
 */
async function finalReplyOfRun(
  transaction: Transaction<DatabaseSchema>,
  run: {
    readonly id: RunId;
    readonly threadId: ThreadId;
  },
  outcome: "completed" | "failed",
): Promise<string | null> {
  if (outcome === "completed") {
    const answers = await runAnswers(transaction, run);
    if (answers.length === 0) return null;
    const parts = answers
      .map((message) =>
        message.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n")
          .trim(),
      )
      .filter((text) => text.length > 0);
    // Null means no substantive reply; an empty string preserves a non-text reply.
    if (parts.length === 0) return "";
    // Only its engine knows a remark on the way from an answer.
    return answers.every(({ phase }) => phase === "commentary")
      ? boundedAnswers([noFinalReplyNote, ...parts])
      : boundedAnswers(parts);
  }
  const message = await runReply(transaction, run);
  if (!message) return null;
  const text = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
  // Null means no substantive reply; an empty string preserves a non-text reply.
  return text;
}

/**
 * Called by Run finalization after the Run became terminal. A completed or
 * failed Run with nothing left to wait for finishes its open Assignment with
 * its own final reply; otherwise the Assignment stays open and the Run's end
 * only changes its summary. A Run whose end is `unknown` (its stop could not be
 * proven: it may have finished what it was doing) never finishes it as failed:
 * it stays open while the task is held. A confirmed stop can tell the parent.
 */
export async function settleAssignmentAfterRun(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly assignmentId: AssignmentId;
    readonly failureSummary: string | null;
    readonly recovering?: boolean;
    readonly finishedAt: Date;
    readonly run: {
      readonly id: RunId;
      readonly threadId: ThreadId;
    };
    readonly status: "completed" | "failed" | "interrupted" | "unknown";
  },
): Promise<void> {
  const row = await transaction
    .selectFrom("delegations")
    .select("status")
    .where("id", "=", input.assignmentId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  const outcome = input.status;
  if (
    input.recovering ||
    outcome === "unknown" ||
    row.status !== "open" ||
    (await threadOrAssignmentHasPendingWork(transaction, {
      assignmentId: input.assignmentId,
    }))
  ) {
    return touchAssignment(transaction, input.assignmentId);
  }
  const reply =
    outcome === "interrupted" ? null : await finalReplyOfRun(transaction, input.run, outcome);
  const resultText =
    outcome === "interrupted"
      ? "The task was stopped."
      : outcome === "completed"
        ? boundedResult(reply === null ? "" : reply || "The task ended without a written reply.")
        : boundedResult(
            `${input.failureSummary ? `The task stopped because of an error: ${input.failureSummary}` : "The task stopped because of an error."}${reply ? `\n\nLast reply before the error:\n${reply}` : ""}`,
          );
  const finished = await transaction
    .updateTable("delegations")
    .set((expression) => ({
      finishedAt: input.finishedAt,
      resultRunId: input.run.id,
      resultText,
      revision: expression("revision", "+", 1),
      status: outcome === "interrupted" ? "cancelled" : outcome,
      updatedAt: input.finishedAt,
    }))
    .where("id", "=", input.assignmentId)
    .where("status", "=", "open")
    .returningAll()
    .executeTakeFirstOrThrow();
  markDelegationTaskWorkChanged(transaction, finished);
  await publishAssignmentSummaries(transaction, finished, true);
}

/**
 * An open Assignment with nothing left to run or wait for settles as its last Run ended. Asked by
 * whatever takes away work without starting a Run (a child task cancelled, a message withdrawn, a
 * Request closed): no Run is left to end and settle it, and its assigner would wait for good.
 */
export async function settleIdleAssignment(
  transaction: Transaction<DatabaseSchema>,
  assignmentId: AssignmentId,
): Promise<boolean> {
  const last = await transaction
    .selectFrom("runs")
    .innerJoin("delegations", "delegations.id", "runs.assignmentId")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select(["runs.id", "runs.threadId", "runs.status", "runs.failure", "threads.limitRecovery"])
    .where("runs.assignmentId", "=", assignmentId)
    .where("delegations.status", "=", "open")
    .orderBy("runs.runOrdinal", "desc")
    .limit(1)
    .executeTakeFirst();
  if (
    !last ||
    (last.status !== "completed" && last.status !== "failed" && last.status !== "interrupted") ||
    last.failure?.code === runTerminationUnprovenCode ||
    // It goes on by itself when its account's limit resets.
    last.limitRecovery?.autoResume ||
    (await threadOrAssignmentHasPendingWork(transaction, { assignmentId }))
  )
    return false;
  await settleAssignmentAfterRun(transaction, {
    assignmentId,
    failureSummary: failureSummary(last.failure ?? undefined) || null,
    finishedAt: new Date(),
    run: { id: last.id, threadId: last.threadId },
    status: last.status,
  });
  return true;
}
export interface AssignmentMutationResult {
  readonly assignment: AssignmentSummary;

  readonly wasDuplicate: boolean;
}
export interface CancelAssignmentInput {
  readonly actorRunId?: RunId;
  readonly assignmentId: AssignmentId;
  readonly idempotencyKey: string;
  readonly requestedBy: UserId;
}
export interface CancelAssignmentResult extends AssignmentMutationResult {
  readonly interruptCommands: readonly CommandRow[];
  /** The grants of the Runs the cancellation interrupts. */
  readonly revokedGrants: readonly RevokedRunGrant[];
}

interface ObservedAssignment {
  readonly createdBy: UserId;
}

/** The personal owner may stop any task. */
async function requireCancelOwner(
  transaction: Transaction<DatabaseSchema>,
  _observed: ObservedAssignment,
  requestedBy: UserId,
  _lock: boolean,
): Promise<void> {
  await requirePersonalOwner(transaction, requestedBy);
}

async function requireCancelScope(
  transaction: Transaction<DatabaseSchema>,
  input: CancelAssignmentInput,
): Promise<void> {
  if (!input.actorRunId) return;
  const actor = await transaction
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select(["runs.requestedBy", "runs.status", "runs.threadId", "threads.lineageRootThreadId"])
    .where("runs.id", "=", input.actorRunId)
    .executeTakeFirst();
  if (
    !actor ||
    actor.requestedBy !== input.requestedBy ||
    !["running", "waiting"].includes(actor.status)
  ) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Cancelling Run is no longer active",
    });
  }
  const worker = await transaction
    .selectFrom("delegations")
    .innerJoin("threads", "threads.id", "delegations.childThreadId")
    .select("delegations.childThreadId")
    .where("delegations.id", "=", input.assignmentId)
    .executeTakeFirst();
  if (!worker) {
    throw new OpensteerError({
      code: "forbidden",
      message: "This task is outside the agent's consent scope",
    });
  }
  if (worker.childThreadId === actor.threadId) {
    throw new OpensteerError({ code: "forbidden", message: "A Run cannot stop its own task" });
  }
}

function cancellableAssignmentTree(assignmentId: AssignmentId) {
  return sql<{ id: AssignmentId; childThreadId: ThreadId }>`
    with recursive tree as (
      select id, child_thread_id from delegations where id = ${assignmentId} and status = 'open'
      union
      select child.id, child.child_thread_id from delegations child
        join tree on child.parent_assignment_id = tree.id
        where ${reachableDelegation("child")}
    ) select id, child_thread_id as "childThreadId" from tree
  `;
}

/** The worker Threads affected by cancellation, read before command admission. */
export async function assignmentTreeThreadIds(
  database: Kysely<DatabaseSchema>,
  assignmentId: AssignmentId,
): Promise<readonly ThreadId[]> {
  const { rows } = await cancellableAssignmentTree(assignmentId).execute(database);
  return [...new Set(rows.map(({ childThreadId }) => childThreadId))].sort();
}
export async function cancelAssignmentInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: CancelAssignmentInput,
): Promise<CancelAssignmentResult> {
  const observed = await transaction
    .selectFrom("delegations")
    .innerJoin("threads", "threads.id", "delegations.childThreadId")
    .select(["delegations.childThreadId", "threads.createdBy", "threads.environmentId"])
    .where("delegations.id", "=", input.assignmentId)
    .executeTakeFirst();
  if (!observed)
    throw new OpensteerError({
      code: "not_found",
      message: "Delegation not found",
    });
  await requireCancelOwner(transaction, observed, input.requestedBy, false);
  await requireCancelScope(transaction, input);
  await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
  const payload = {
    ...(input.actorRunId
      ? {
          actorRunId: input.actorRunId,
        }
      : {}),
    assignmentId: input.assignmentId,
    type: "assignment.cancel",
  } as const;
  const existing = await transaction
    .selectFrom("commands")
    .select(["id", "payload", "type"])
    .where("requestedBy", "=", input.requestedBy)
    .where("idempotencyKey", "=", input.idempotencyKey)
    .executeTakeFirst();
  if (existing) {
    if (existing.type !== "assignment.cancel" || !isDeepStrictEqual(existing.payload, payload)) {
      throw idempotencyConflict(input.idempotencyKey);
    }
    const row = await transaction
      .selectFrom("delegations")
      .selectAll()
      .where("id", "=", input.assignmentId)
      .executeTakeFirstOrThrow();
    return {
      assignment: await assignmentSummaryInTransaction(transaction, row),
      interruptCommands: [],
      revokedGrants: [],
      wasDuplicate: true,
    };
  }
  const now = new Date();
  const { rows: tree } = await cancellableAssignmentTree(input.assignmentId).execute(transaction);
  if (!tree.length)
    throw new OpensteerError({ code: "conflict", message: "Delegation is already finished" });
  const ids = tree.map(({ id }) => id);
  await transaction
    .selectFrom("delegations")
    .select("id")
    .where("id", "in", ids)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const [target] = await cancelAssignmentRowsInTransaction(transaction, [input.assignmentId], now);
  if (!target)
    throw new OpensteerError({ code: "conflict", message: "Delegation is already finished" });
  // Fence the tree now, then drain in batches even if a result Run ends in the meantime.
  await transaction
    .updateTable("delegations")
    .set({ cancellationRootId: target.id })
    .where("id", "in", ids)
    .where((eb) => eb.or([eb("id", "=", target.id), eb("cancellationRootId", "is", null)]))
    .execute();
  await publishAssignmentSummaries(transaction, target, true);
  await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId: await principalIdForUser(transaction, input.requestedBy),
      authoritySource: jsonValue({
        kind: "assignment-cancel",
        userId: input.requestedBy,
      }),
      dispatcherId: null,
      environmentId: observed.environmentId,
      id: createId("command"),
      idempotencyKey: input.idempotencyKey,
      lastError: null,
      payload: jsonValue(payload),
      requestedBy: input.requestedBy,
      runId: input.actorRunId ?? null,
      status: "succeeded",
      threadId: observed.childThreadId,
      type: "assignment.cancel",
    })
    .executeTakeFirstOrThrow();
  return {
    assignment: await assignmentSummaryInTransaction(transaction, target),
    interruptCommands: [],
    revokedGrants: [],
    wasDuplicate: false,
  };
}

export async function drainAssignmentCancellation(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  root?: AssignmentId,
): Promise<Pick<CancelAssignmentResult, "interruptCommands" | "revokedGrants">> {
  const interruptCommands: CommandRow[] = [];
  const revokedGrants: RevokedRunGrant[] = [];
  for (;;) {
    const next = await commitPersonalMutation(database, async (tx) => {
      const assignment = await tx
        .selectFrom("delegations")
        .selectAll()
        .where("cancellationRootId", "is not", null)
        .$if(root !== undefined, (query) => query.where("cancellationRootId", "=", root!))
        .orderBy("id")
        .limit(1)
        .executeTakeFirst();
      if (!assignment?.cancellationRootId) return null;
      const now = new Date();
      if (assignment.status === "open") {
        const [cancelled] = await cancelAssignmentRowsInTransaction(tx, [assignment.id], now);
        if (cancelled) await publishAssignmentSummaries(tx, cancelled, true);
        return {};
      }

      const inputs = await tx
        .selectFrom("threadInputs")
        .select("messageId")
        .where("assignmentId", "=", assignment.id)
        .where(sql<boolean>`state = 'pending'`)
        .orderBy("messageId")
        .limit(16)
        .execute();
      if (inputs.length) {
        await lockThreadRow(tx, assignment.childThreadId);
        await lockThreadProviderSession(tx, assignment.childThreadId);
        const rows = await tx
          .updateTable("threadInputs")
          .set({ state: "cancelled", cancelReason: "assignment-cancelled", updatedAt: now })
          .where(
            "messageId",
            "in",
            inputs.map(({ messageId }) => messageId),
          )
          .returning(["threadId", "messageId"])
          .execute();
        for (const row of rows) await refreshInputQueue(tx, row.threadId, row.messageId);
        return {};
      }

      const pending = await tx
        .selectFrom("requests")
        .innerJoin("runs", "runs.id", "requests.originatingRunId")
        .select("requests.id")
        .where("requests.originatingThreadId", "=", assignment.childThreadId)
        .where("runs.assignmentId", "=", assignment.id)
        .where(sql<boolean>`requests.status = 'pending'`)
        .orderBy("requests.id")
        .limit(16)
        .execute();
      if (pending.length) {
        await cancelPending(tx, {
          reason: "source-closed",
          resolvedAt: now,
          requestIds: pending.map(({ id }) => id),
        });
        return {};
      }

      const run = await tx
        .selectFrom("runs")
        .select(["id", "status", "bindingGeneration", "threadId", "environmentId", "requestedBy"])
        .where("threadId", "=", assignment.childThreadId)
        .where("assignmentId", "=", assignment.id)
        .where("status", "in", nonTerminalRunStatuses)
        .where("finishIntent", "is", null)
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom("commands")
                .select("id")
                .whereRef("runId", "=", "runs.id")
                .where("type", "=", "run.interrupt")
                .where("status", "in", ["pending", "dispatched", "succeeded"]),
            ),
          ),
        )
        .orderBy("id")
        .limit(1)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!run) {
        await tx
          .updateTable("delegations")
          .set({ cancellationRootId: null })
          .where("id", "=", assignment.id)
          .execute();
        return {};
      }
      await lockThreadRow(tx, run.threadId);
      await lockRunProjectionRows(tx, { runIds: [run.id], threadIds: [run.threadId] });
      if (
        run.status === "queued" ||
        (run.status === "starting" && run.bindingGeneration === null)
      ) {
        await finalizeRunTransaction(tx, {
          completedAt: now,
          links,
          queuedInputCancellation: "activation-input",
          requestCancellationReason: "source-closed",
          runId: run.id,
          source: "host",
          status: "interrupted",
        });
        return {};
      }
      const command = await persistRunnerControlCommand(tx, {
        actorPrincipalId: await principalIdForUser(tx, run.requestedBy),
        authoritySource: jsonValue({
          assignmentId: assignment.cancellationRootId,
          kind: "assignment-cancel",
        }),
        dispatcherId: null,
        environmentId: run.environmentId,
        id: createId("command"),
        idempotencyKey: `assignment-cancel:${assignment.cancellationRootId}:${run.id}`,
        lastError: null,
        payload: jsonValue({ runId: run.id, threadId: run.threadId, type: "run.interrupt" }),
        requestedBy: run.requestedBy,
        runId: run.id,
        status: "pending",
        threadId: run.threadId,
        type: "run.interrupt",
      });
      const grants = await revokeRunGrants(tx, [run.id], "assignment-cancelled");
      return { command, grants };
    });
    if (!next) break;
    if (next.command) interruptCommands.push(next.command);
    if (next.grants) revokedGrants.push(...next.grants);
  }
  return { interruptCommands, revokedGrants };
}

/** The caller reserves the complete Assignment tree before mutating it. */
export async function cancelAssignmentRowsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  ids: readonly AssignmentId[],
  now: Date,
) {
  if (!ids.length) return [];
  const cancelled = await transaction
    .updateTable("delegations")
    .set((expression) => ({
      finishedAt: now,
      resultRunId: null,
      resultText: null,
      revision: expression("revision", "+", 1),
      status: "cancelled",
      updatedAt: now,
    }))
    .where("id", "in", [...ids])
    .where("status", "=", "open")
    .returningAll()
    .execute();
  for (const edge of cancelled) markDelegationTaskWorkChanged(transaction, edge);
  const parents = new Set(cancelled.flatMap((row) => row.parentAssignmentId ?? []));
  for (const id of [...parents].sort()) await settleIdleAssignment(transaction, id);
  return cancelled;
}
