import { outsideName } from "@opensteer/shared/outsideName";
import type { PersonalInputQueue } from "@opensteer/protocol";
import { agentResumeReason, findModel, type AuthSessionId } from "@opensteer/core";
import { modeWithinCeiling } from "./access-ceiling.js";
import {
  accountOwnerRefusal,
  assertAccountOwnerStays,
  getHarnessCatalog,
  rememberExecutionChoice,
  type HarnessInstanceRecord,
} from "./harness-store.js";
import { assignmentWasCancelled } from "./execution-authority.js";
import { admitBridgeSender, chatWaitingError } from "./bridge-admission.js";
import { writeExecutionItem } from "./execution-changes.js";
import {
  republishPendingRequestsShowing,
  unreadTaskContribution,
} from "./personal-attention-store.js";
import {
  activePersonalMutation,
  commitPersonalMutation,
  markDelegationTaskWorkChanged,
  wakeExecutionCommands,
  wakeRequestDeadlines,
} from "./personal-mutation.js";
import { syncTranscriptMessage } from "./message-visibility.js";
import { refreshInputQueue } from "./waiting-inputs.js";
import { executionDate, withPersonalReadTransaction } from "./personal-transaction.js";
import {
  liveInputLease,
  inputEditEligibility,
  inputLeaseBarrier,
  assertInputLease,
  lockInputQueueProjection,
  advanceThreadQueue,
  clearInputLease,
} from "./waiting-inputs.js";
import { companyOf } from "./company.js";
import { agentsHeld, connectionWaits, stoppedBy } from "./connection-liveness.js";
import { compactionIsEligible } from "./compaction-eligibility.js";
import { earlierSession } from "./earlier-session.js";
import { computeFreshSessionInitialContext, freshContextBoundary } from "./fresh-context.js";
import {
  connectionIsWaiting,
  lineagePersonalContext,
  readLiveAgentConnectionRow,
} from "./resource-access.js";
import { runContextLineageForRow } from "./run-personal-context.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  AgentStopped,
  assertLineageCompatibleReuse,
  bindingAgentConnectionId,
  assertPersonMayContinue,
  assertSendEligible,
  connectionTaskReadScope,
  executionEnvironmentAdmitted,
  liveDelegatingConnection,
  meetsConnectionFloor,
  sendEligible,
} from "./resource-access.js";
import { recordPersonWaited } from "./run-visibility.js";
import {
  isBatchedExecuteSteerPayload,
  sqlIsBatchedExecuteSteer,
  sqlPayloadFlag,
} from "./steer-delivery.js";
import {
  taskQuestionCause,
  taskQuestionNoticeSource,
  taskQuestionNoticeIsPending,
} from "./task-question-notices.js";
import { automationNoticeIsNews } from "./automation-failure-store.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { z } from "zod";
import { isPlaceContentPart, taskOrderKeyAt } from "@opensteer/core";
import { lockRunProjectionRows, lockThreadProjectionParents } from "./run-projection-locks.js";
import { recordIncludedBrowserPages } from "./browser-session-store.js";
import { TransactionScopeChanged } from "./connection.js";

import { harnessRevisionChanged, prepareThreadInsertion } from "./thread-insertion.js";
import { projectThreadState, publishRunQueue, publishThreadSummary } from "./thread-status.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ChannelConversationIdSchema, type PrincipalId } from "@opensteer/channel-core";
import {
  ArtifactContentPartSchema,
  deriveThreadStatus,
  harnessUsageLimitFailureCode,
  placeInputFailure,
  ContentPartSchema,
  MessageContentSchema,
  MessageIdSchema,
  MessageAuthorSchema,
  nonTerminalRunStatuses,
  normalizeThreadFolder,
  ModelSelectionSchema,
  planSessionTransition,
  sameModelSelection,
  OpensteerError,
  ReplyTargetSchema,
  ThreadAccessModeSchema,
  ThreadInputPolicySchema,
  type ThreadInputPolicy,
  requestOptionDeclines,
  backgroundEndedCause,
  backgroundWakeCause,
  createId,
  moveQueueItem,
  modelEffortLabel,
  utf8Prefix,
  threadAccessModeAtMost,
  requestTitleText,
  RequestIdSchema,
  type RequestId,
  threadReportMaxPendingEntries,
  threadReportMaxPendingSerializedBytes,
  threadReportBatchMaxEntries,
  threadReportBatchMaxSerializedBytes,
  threadInputMaxPendingEntries,
  threadInputMaxPendingSerializedBytes,
  surrogateSafeCut,
  type AssignmentId,
  type CausalChainId,
  type ContentPart,
  type MessageAuthor,
  type MessageExecution,
  type MessageId,
  type MessageKind,
  type HarnessInstanceId,
  type ProviderSessionId,
  type ReplyTarget,
  type RunId,
  type ThreadId,
  type TriggerId,
  type TriggerWatchActivationId,
  type UserId,
  computerRemovedCancelReason,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import { runExecuteInputsMax } from "@opensteer/protocol";
import type {
  CommandRow,
  DatabaseSchema,
  DelegationTable,
  RunRow,
  RunInitialContext,
  RunReportContext,
  ThreadInputTable,
  ThreadRow,
} from "./schema.js";
import {
  messageFromRow,
  runFromRow,
  threadFromRow,
  threadPendingRequestsSelection,
  threadVisitSelection,
  threadProviderSessionSelection,
  threadContinuationIdentitySelection,
  threadInputFromRow,
} from "./thread-row-mappers.js";
import {
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  lockThreadRow,
  principalIdForUser,
  requireBoundedIdentity,
  requireExecutionEnvironmentAccess,
  safeCount,
  stoppedFromChat,
  systemPrincipalId,
  threadExecutionIsAvailableToUser,
  threadPathLinks,
} from "./store-primitives.js";
import type {
  CancelledThreadInput,
  CancelThreadInputRequest,
  DelegateThreadRequest,
  DelegatedThreadResult,
  EnqueuedThreadInput,
  AccountInPlace,
  EnqueueThreadInputRequest,
  MovedThreadInput,
  MoveThreadInputRequest,
  SteerThreadInputRequest,
  ThreadInputSource,
} from "./store.js";
import { requireThreadWriteAuthority } from "./task-done.js";
import {
  assertDelegationDepth,
  descendsByParentLink,
  threadsAbove,
  topLevelThread,
} from "./thread-lineage.js";
import {
  declineForMessage,
  enqueueRunnerControlInTransaction,
  type RunnerControlInput,
} from "./command-store.js";
import { runWasStopped, revokeRunGrants, type RevokedRunGrant } from "./run-grants.js";
import {
  pendingReplacementAttempt,
  resolveRunSteerFacts,
  steeringModeForHolder,
  supersedeCurrentAttempt,
  type ResolvedRunHolder,
} from "./run-attempts.js";
import { claimMessageAttachments, requestResolvedCause } from "./attachment-store.js";
import { resolveMessageQuote } from "./message-quotes.js";
import { describeTranscriptMessage, transcriptMessageTextBytes } from "./transcript-store.js";
import {
  assignmentAcceptsRunWork,
  assignmentSummaryInTransaction,
  publishAssignmentSummaries,
  runAssignmentAcceptsWork,
  wakeAssignmentReturnOnCommit,
} from "./assignment-store.js";
import {
  assertThreadCaller,
  callerAuthoritySource,
  lockThreadCaller,
  threadCallerLineageId,
  type ThreadCallerAuthority,
} from "./thread-caller.js";
import { runLiveAssignment } from "./work-predicates.js";

/** A steer keeps the original source unless reviewed. A move or cancellation
 * records who changed the queue, independently of who sent the message. */
function queueEditSource(
  request: SteerThreadInputRequest | MoveThreadInputRequest | CancelThreadInputRequest,
  row?: Pick<Selectable<ThreadInputTable>, "authoritySource">,
) {
  const caller = request.authority;
  if (caller?.kind === "connection" && caller.approved)
    return jsonValue(callerAuthoritySource(caller, request.requestedBy));
  if (row) return row.authoritySource;
  return jsonValue(
    caller?.kind === "connection"
      ? { kind: "personal", callerKey: `connection:${caller.connectionId}` }
      : callerAuthoritySource(caller, request.requestedBy),
  );
}

function canManageQueuedInput(
  row: {
    readonly requestedBy: UserId;
    readonly authoritySource: Readonly<Record<string, unknown>>;
  },
  request: {
    readonly requestedBy: UserId;
    readonly authority?: import("./thread-caller.js").ThreadCallerAuthority;
  },
): boolean {
  if (row.requestedBy !== request.requestedBy) return false;
  const source = row.authoritySource;
  if (source.kind === "user-session") return true;
  const caller = request.authority;
  if (!caller) return source.kind === "connection";
  switch (caller.kind) {
    case "connection":
      return source.kind === "connection" && source.connectionId === caller.connectionId;
    case "run":
      return source.kind === "thread-agent" && source.threadId === caller.scope.threadId;
    case "trigger":
      return (
        source.kind === "trigger-occurrence" && source.occurrenceId === caller.scope.occurrenceId
      );
    case "watch":
      return (
        source.kind === "watch-observation" && source.activationId === caller.scope.activationId
      );
  }
}

/**
 * The durable Thread Inbox is the sole scheduler for new model input. It owns
 * admission, fixed-batch claiming, active-Run steering, causal chains, and
 * delegation completion. Harnesses receive only references to this state.
 */

type WaitingInputView = PersonalInputQueue["items"][number];

export function fitWaitingInput(view: WaitingInputView, count: number, forAgent: boolean) {
  const attachments = view.message.attachments ?? [];
  // Keep the 900-byte preview and let file metadata use spare space in the
  // same queue budget. At the maximum queue length every row still gets 900.
  const previewBytes = 900;
  const budget =
    attachments.length && !forAgent
      ? Math.min(
          previewBytes + Buffer.byteLength(JSON.stringify(attachments)),
          Math.floor((previewBytes * threadInputMaxPendingEntries) / count),
        )
      : previewBytes;
  while (!forAgent && view.message.preview && Buffer.byteLength(JSON.stringify(view)) > budget) {
    view.message.preview = utf8Prefix(
      view.message.preview,
      Math.floor(Buffer.byteLength(view.message.preview) / 2),
    );
    view.message.truncated = true;
  }
  while (attachments.length && Buffer.byteLength(JSON.stringify(view)) > budget) {
    attachments.pop();
    view.message.truncated = true;
  }
}

export async function readThreadInputQueue(
  transaction: Transaction<DatabaseSchema>,
  request: {
    readonly authority?: import("./thread-caller.js").ThreadCallerAuthority;
    readonly threadId: ThreadId;
    readonly requestedBy: UserId;
    readonly expectedRevision?: string;
    readonly sessionId?: AuthSessionId;
    /** The task's row, read in this transaction by a caller that already authorized its owner. */
    readonly thread?: Selectable<DatabaseSchema["threads"]>;
    /** Active non-terminal Runs already read in this transaction, ordered by `runOrdinal` (limit 2). */
    readonly activeRuns?: readonly RunRow[];
  },
): Promise<PersonalInputQueue> {
  if (!request.thread) await requirePersonalOwner(transaction, request.requestedBy);
  const thread =
    request.thread ??
    (await transaction
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", request.threadId)
      .where("removedAt", "is", null)
      .executeTakeFirst());
  if (!thread)
    throw new OpensteerError({
      code: "not_found",
      message: "Task not found",
    });
  if (
    request.expectedRevision !== undefined &&
    BigInt(thread.inputQueueRevision) < BigInt(request.expectedRevision)
  )
    throw new OpensteerError({
      code: "conflict",
      reason: "input-queue-revision",
      message: "The input queue revision is unavailable",
    });
  const runs =
    request.activeRuns ??
    (await transaction
      .selectFrom("runs")
      .selectAll()
      .where("threadId", "=", thread.id)
      .where("status", "in", nonTerminalRunStatuses)
      .orderBy("runOrdinal")
      .limit(2)
      .execute());
  const head = runs[0];
  const active =
    head && steerableRunStatuses.some((status) => status === head.status) ? head : undefined;
  // Most open tasks have nothing to steer, so that is asked first.
  const target =
    !thread.inputQueuePaused &&
    thread.status !== "archived" &&
    active !== undefined &&
    active.requestedBy === request.requestedBy &&
    active.environmentId === thread.environmentId
      ? await resolveSteerTarget(transaction, active)
      : null;
  const steerTarget =
    target !== null &&
    (await threadExecutionIsAvailableToUser(transaction, thread.id, request.requestedBy))
      ? target
      : null;
  const rows = await waitingThreadInputs(transaction, thread.id);
  const messages = rows.length
    ? await transaction
        .selectFrom("messages")
        .select([
          "messages.id",
          "messages.kind",
          "messages.author",
          "messages.revision",
          "messages.createdAt",
          "messages.editedAt",
          // The card for this message may be staged in this commit; read the message itself.
          sql<string>`(
            select coalesce(left(string_agg(left(part->>'text', ${transcriptMessageTextBytes + 1}),
              E'\n' order by n) filter (where part->>'type' = 'text'), ${transcriptMessageTextBytes + 1}), '')
            from jsonb_array_elements(messages.content) with ordinality as parts(part, n)
          )`.as("text"),
          sql<unknown[]>`(
            select coalesce(jsonb_agg(part order by n) filter (where part->>'type' <> 'text'), '[]'::jsonb)
            from jsonb_array_elements(messages.content) with ordinality as parts(part, n)
          )`.as("richParts"),
          sql<unknown>`(
            select coalesce(jsonb_agg(part), '[]'::jsonb)
            from (select part from jsonb_path_query(
              messages.content, '$[*] ? (@.type == "artifact")'
            ) part limit 6) artifacts
          )`.as("attachments"),
        ])
        .where(
          "messages.id",
          "in",
          rows.map(({ messageId }) => messageId),
        )
        .execute()
    : [];
  const byId = new Map(messages.map((message) => [message.id, message]));
  const seeding = new Set(
    rows.length && !request.authority
      ? (
          await transaction
            .selectFrom("runs")
            .select("seedInputId")
            .where(
              "seedInputId",
              "in",
              rows.map(({ messageId }) => messageId),
            )
            .where("status", "in", nonTerminalRunStatuses)
            .execute()
        ).map(({ seedInputId }) => seedInputId)
      : [],
  );
  const items: WaitingInputView[] = [];
  let queuedChoice = thread;
  // The first message that waits for its agent holds back those behind it (`ensureQueuedRun`).
  const heldFrom = await firstHeldByConnection(transaction, thread, rows);
  for (const [index, row] of rows.entries()) {
    const message = byId.get(row.messageId);
    if (!message) throw new Error("Pending input lost its message");
    const own = row.state === "pending" && canManageQueuedInput(row, request);
    const liveLease = liveInputLease(transaction, row);
    const lease = liveLease
      ? {
          deviceLabel: utf8Prefix(liveLease.deviceLabel, 100),
          expiresAt: liveLease.expiresAt,
          ownedBySession: row.editLeaseSessionId === request.sessionId,
        }
      : null;
    const attachments = z.array(ArtifactContentPartSchema).parse(message.attachments);
    const card = describeTranscriptMessage({
      kind: message.kind,
      content: {
        hasContent: true,
        hasRichParts: message.richParts.length > 0,
        text: message.text,
        richParts: message.richParts,
      },
      author: message.author,
      edited: message.revision > 0,
      admittedSeed: false,
      seedInRun: false,
      assigned: false,
      direct: false,
    }).view;
    const pick = await inputPick(transaction, queuedChoice, row);
    queuedChoice = inputChoice(queuedChoice, pick);
    const view = {
      message: {
        id: message.id,
        revision: message.revision,
        ...(message.revision > 0 && message.editedAt
          ? { edit: { revision: message.revision, editedAt: message.editedAt.toISOString() } }
          : {}),
        author: message.author,
        createdAt: message.createdAt.toISOString(),
        preview: card.preview ?? "",
        truncated: card.truncated ?? false,
        ...(attachments.length ? { attachments } : {}),
      },
      input: {
        messageId: row.messageId,
        state: row.state,
        queueRank: row.queueRank,
        ...(pick ? { execution: pick } : {}),
        ...(active && waitsForBackground(active, queuedChoice)
          ? { waitsFor: "background-work" as const }
          : {}),
        ...(heldFrom && index >= heldFrom.index ? { waitingReason: heldFrom.reason } : {}),
      },
      canEdit:
        !request.authority &&
        (await inputEditEligibility(
          transaction,
          thread,
          row,
          message,
          request.requestedBy,
          seeding.has(row.messageId),
        )),
      lease,
      canCancel: own && thread.status !== "archived",
      canMove: own && thread.status !== "archived",
      canSteer: Boolean(
        steerTarget !== null &&
        active !== undefined &&
        own &&
        !row.freshContext &&
        (message.richParts.length === 0 ||
          steerContentFailure(steerTarget, ContentPartSchema.array().parse(message.richParts)) ===
            null) &&
        canSteerInput(transaction, active, thread, row, pick),
      ),
    };
    fitWaitingInput(view, rows.length, Boolean(request.authority));
    items.push(view);
  }
  return {
    threadId: thread.id,
    revision: thread.inputQueueRevision,
    paused: thread.inputQueuePaused,
    steerRunId: steerTarget !== null && active !== undefined ? active.id : null,
    items,
  };
}

/** The first of a task's waiting messages that its connection holds. */
async function firstHeldByConnection(
  transaction: Transaction<DatabaseSchema>,
  thread: Pick<ThreadRow, "originConnectionId">,
  rows: readonly Pick<Selectable<ThreadInputTable>, "connectionId">[],
): Promise<{ readonly index: number; readonly reason: string } | null> {
  const connections = rows.map((row) => thread.originConnectionId ?? row.connectionId);
  const named = connections.filter((id) => id !== null);
  if (!named.length) return null;
  const waiting = await transaction
    .selectFrom("agentConnections")
    .select(["id", stoppedBy.as("label")])
    .where("id", "in", named)
    .where(connectionWaits(transaction))
    .execute();
  const index = connections.findIndex((id) => waiting.some((connection) => connection.id === id));
  if (index < 0) return null;
  const label = waiting.find((row) => row.id === connections[index])?.label;
  const reason = agentsHeld(transaction) ?? (label && agentResumeReason(label));
  return reason ? { index, reason } : null;
}

const steerableRunStatuses = ["queued", "starting", "running"] as const;

type ResolvedSteerRoute = "join-queued" | "native" | "deferred-restart" | "restart";

interface ResolvedSteerTarget {
  readonly holder: ResolvedRunHolder;
  readonly route: ResolvedSteerRoute;
  /** True when joining an already-pending `steer_restart` replacement (no new interrupt needed). */
  readonly joinExistingReplacement?: boolean;
}

type SteerCandidateRun = Pick<
  RunRow,
  | "bindingGeneration"
  | "environmentId"
  | "finishIntent"
  | "harnessInstanceId"
  | "id"
  | "maintenance"
  | "providerSessionId"
  | "reportContext"
  | "seedInputId"
  | "startHoldReason"
  | "status"
>;

/**
 * Resolves how an active Run (`queued`, `starting`, or `running`) can take a
 * steered message right now, along with its resolved Runner/driver descriptor,
 * or null when it cannot accept steering.
 *
 * - `join-queued`: Run has not dispatched `run.execute` yet; coalesces the
 *   message into its initial batch (works for both native and restart drivers).
 * - `native`: Native-steering driver; dispatches immediately if `running`, or
 *   parks until `run.started` if `starting` (or `queued` at initial batch cap).
 * - `deferred-restart`: Restart-only driver while `starting` (or `queued` at
 *   batch cap); parks until `run.started` confirms the seed landed, then
 *   triggers a single attempt restart.
 * - `restart`: Restart-only driver while `running`, or joining an already
 *   waiting `steer_restart` replacement attempt before it enters `starting`.
 */
async function resolveSteerTarget(
  transaction: Transaction<DatabaseSchema>,
  run: SteerCandidateRun,
): Promise<ResolvedSteerTarget | null> {
  if (
    run.maintenance !== null ||
    run.finishIntent !== null ||
    run.startHoldReason !== null ||
    !steerableRunStatuses.some((status) => status === run.status)
  ) {
    return null;
  }
  const facts = await resolveRunSteerFacts(transaction, run);
  if (!facts) return null;
  if (facts.replacementReason === "recovery") return null;
  // While Attempt 1 is winding down (`running`) or Attempt 2 is still `queued`
  // before its first claim (`!replacementBatchFrozen`), additional steers join
  // Attempt 2's batch directly. Once Attempt 2 enters `starting` (even if later
  // returned to `queued` by retry), its batch is frozen and later steers defer
  // to its start so order never inverts behind parked deferred steers.
  if (
    facts.replacementReason === "steer_restart" &&
    (run.status === "running" || (run.status === "queued" && !facts.replacementBatchFrozen))
  ) {
    if (facts.wasStopped) return null;
    if ((await restartInputCount(transaction, run.id)) >= runExecuteInputsMax) return null;
    return { holder: facts.holder, joinExistingReplacement: true, route: "restart" };
  }
  if (run.status === "running" || run.bindingGeneration !== null) {
    if (!facts.hasActiveGrant) return null;
  } else if (facts.wasStopped) {
    return null;
  }
  const mode = steeringModeForHolder(facts.holder);
  if (!mode) return null;
  if (run.status === "running") {
    return { holder: facts.holder, route: mode };
  }
  // Only coalesce into the initial `run.execute` batch while `claimRunInputBatch`
  // has not frozen it yet (`reportContext === null`). If a `starting` Run was
  // returned to `queued` by retry/recovery after freezing its batch, later steers
  // must park behind any steers parked during `starting` so order never inverts.
  if (run.status === "queued" && run.reportContext === null) {
    if ((await queuedBatchInputCount(transaction, run.id, run.seedInputId)) < runExecuteInputsMax) {
      return { holder: facts.holder, route: "join-queued" };
    }
    if (mode === "native") return { holder: facts.holder, route: "native" };
    return (await deferredRestartInputCount(transaction, run.id)) < runExecuteInputsMax
      ? { holder: facts.holder, route: "deferred-restart" }
      : null;
  }
  // `starting`, or a retried `queued` Run whose initial batch is already frozen.
  if (mode === "native") return { holder: facts.holder, route: "native" };
  return (await deferredRestartInputCount(transaction, run.id)) < runExecuteInputsMax
    ? { holder: facts.holder, route: "deferred-restart" }
    : null;
}

/**
 * The messages the Run's waiting replacement attempt starts with: those an
 * active (non-deferred) restart handed it, and a conversation's that its
 * dispatch took along.
 */
async function restartInputCount(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<number> {
  const joined = await transaction
    .selectFrom("threadInputs")
    .leftJoin("commands", "commands.id", "threadInputs.steerCommandId")
    .select(({ fn }) => fn.countAll<string>().as("count"))
    .where("threadInputs.runId", "=", runId)
    .where("threadInputs.state", "=", "claimed")
    .where("threadInputs.policy", "!=", "report")
    .where((expression) =>
      expression.or([
        expression("threadInputs.steerCommandId", "is", null),
        expression.and([
          expression("commands.type", "=", "run.restart"),
          sqlPayloadFlag("commands", "deferred", false),
        ]),
      ]),
    )
    .executeTakeFirstOrThrow();
  return Number(joined.count);
}

/** Deferred restart steers parked while the current attempt is still `starting`. */
async function deferredRestartInputCount(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<number> {
  const parked = await transaction
    .selectFrom("threadInputs")
    .innerJoin("commands", "commands.id", "threadInputs.steerCommandId")
    .select(({ fn }) => fn.countAll<string>().as("count"))
    .where("threadInputs.runId", "=", runId)
    .where("threadInputs.state", "=", "claimed")
    .where("threadInputs.policy", "!=", "report")
    .where("commands.type", "=", "run.restart")
    .where(sqlPayloadFlag("commands", "deferred", true))
    .executeTakeFirstOrThrow();
  return Number(parked.count);
}

/** Messages that will travel in a queued Run's initial `run.execute` batch. */
async function queuedBatchInputCount(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  seedInputId: MessageId,
): Promise<number> {
  const row = await transaction
    .selectFrom("threadInputs")
    .leftJoin("commands", "commands.id", "threadInputs.steerCommandId")
    .select(({ fn }) => fn.countAll<string>().as("count"))
    .where("threadInputs.policy", "!=", "report")
    .where((eb) =>
      eb.or([
        eb.and([
          eb("threadInputs.messageId", "=", seedInputId),
          eb("threadInputs.state", "=", "pending"),
        ]),
        eb.and([
          eb("threadInputs.runId", "=", runId),
          eb("threadInputs.state", "=", "claimed"),
          eb.or([
            eb("threadInputs.steerCommandId", "is", null),
            eb.and([
              eb("commands.type", "=", "run.steer"),
              sqlPayloadFlag("commands", "batchedInExecute", true),
            ]),
          ]),
        ]),
      ]),
    )
    .executeTakeFirstOrThrow();
  return Number(row.count);
}

function steerCommandSpec(
  target: ResolvedSteerTarget,
  run: Pick<RunRow, "bindingGeneration" | "id" | "status" | "threadId">,
  messageId: MessageId,
): {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: "pending" | "succeeded";
  readonly supersede: boolean;
  readonly type: "run.steer" | "run.restart";
  readonly wake: boolean;
} {
  switch (target.route) {
    case "join-queued":
      return {
        type: "run.steer",
        status: "pending",
        payload: {
          type: "run.steer",
          runId: run.id,
          threadId: run.threadId,
          messageId,
          batchedInExecute: true,
        },
        wake: false,
        supersede: false,
      };
    case "native":
      return {
        type: "run.steer",
        status: "pending",
        payload: {
          type: "run.steer",
          runId: run.id,
          threadId: run.threadId,
          messageId,
        },
        // While `queued` or `starting`, `run.started` will wake dispatch as soon as the Run opens.
        wake: run.status === "running",
        supersede: false,
      };
    case "deferred-restart":
      return {
        type: "run.restart",
        status: "pending",
        payload: {
          type: "run.restart",
          runId: run.id,
          threadId: run.threadId,
          messageId,
          deferred: true,
        },
        wake: false,
        supersede: false,
      };
    case "restart":
      if (target.joinExistingReplacement) {
        return {
          type: "run.restart",
          status: "succeeded",
          payload: {
            ...(run.bindingGeneration !== null ? { bindingGeneration: run.bindingGeneration } : {}),
            type: "run.restart",
            runId: run.id,
            threadId: run.threadId,
            messageId,
          },
          wake: false,
          supersede: false,
        };
      }
      return {
        type: "run.restart",
        status: "pending",
        payload: restartPayload(run, messageId),
        wake: true,
        supersede: true,
      };
  }
}

/**
 * The sources that are the person themselves writing in the app. Everything else that reaches a
 * conversation — Triggers, watches, tasks, other agents — keeps its queue.
 */
const personAuthoritySourceKinds = ["user-session"] as const;

/** Whether a message is the person themselves writing, rather than a machine queuing work. */
function isPersonsMessage(input: {
  readonly authoritySource: Readonly<Record<string, unknown>>;
  readonly policy: string;
}): boolean {
  return (
    input.policy === "queue" &&
    personAuthoritySourceKinds.some((kind) => kind === input.authoritySource.kind)
  );
}

function compatibleSteeringTarget(
  target: ReplyTarget | null,
  input: {
    readonly replyTarget: ReplyTarget | null;
    readonly authoritySource: Readonly<Record<string, unknown>>;
  },
): boolean {
  return isDeepStrictEqual(target, input.replyTarget);
}

function changesEngine(run: RunRow, choice: ThreadRow) {
  return (
    run.harnessInstanceId !== choice.harnessInstanceId ||
    run.modelSelection.providerId !== choice.modelSelection.providerId ||
    run.modelSelection.modelId !== choice.modelSelection.modelId
  );
}
function waitsForBackground(run: RunRow, choice: ThreadRow) {
  return run.phase === "background" && changesEngine(run, choice);
}

/** The choices waiting in a task's queue, first to last; null when there are none. */
export const queuedExecutions = (database: Kysely<DatabaseSchema>) => {
  // Whose pick it is matters only between a company's accounts and the person's own.
  const pick = companyOf(database).current
    ? sql`jsonb_build_object('execution', execution, 'authoritySource', authority_source)`
    : sql`execution`;
  return sql<readonly (MessageExecution | QueuedPick)[] | null>`(
  select jsonb_agg(${pick} order by queue_rank) from thread_work_inputs
  where thread_id = threads.id and state = 'pending' and execution is not null)`;
};

/** What the task runs on once its queued choices take effect; null when that changes nothing. */
export async function nextExecution(
  tx: Kysely<DatabaseSchema>,
  thread: ThreadRow,
  queued: readonly (MessageExecution | QueuedPick)[] | null,
) {
  let choice = thread;
  for (const pick of queued ?? [])
    choice = inputChoice(
      choice,
      await inputPick(tx, choice, "execution" in pick ? pick : { execution: pick }),
    );
  return choice.harnessInstanceId === thread.harnessInstanceId &&
    sameModelSelection(choice.modelSelection, thread.modelSelection) &&
    choice.accessMode === thread.accessMode
    ? null
    : {
        harnessInstanceId: choice.harnessInstanceId,
        modelSelection: choice.modelSelection,
        accessMode: choice.accessMode,
      };
}
type QueuedPick = Pick<Selectable<ThreadInputTable>, "execution"> &
  Partial<Pick<Selectable<ThreadInputTable>, "authoritySource">>;
/**
 * What a waiting message chooses for its chat as the chat is now. The person's pick always counts.
 * An account an agent named counts only while it has the owner of the chat's: the person may have
 * taken the chat to the other owner since it was sent, and then the message goes on with the
 * chat's own choice.
 */
export async function inputPick(
  tx: Kysely<DatabaseSchema>,
  chat: Pick<TaskChoice, "harnessInstanceId">,
  { execution, authoritySource }: QueuedPick,
) {
  if (!execution || authoritySource?.kind === "user-session") return execution;
  const refused = await accountOwnerRefusal(
    tx,
    chat.harnessInstanceId,
    execution.harnessInstanceId,
  );
  return refused ? null : execution;
}
type TaskChoice = Pick<ThreadRow, "accessMode" | "harnessInstanceId" | "modelSelection">;
/** What handing a task's waiting messages to its Run reads of the task. */
type InputDeliveryThread = TaskChoice &
  Pick<
    ThreadRow,
    "environmentId" | "id" | "inputQueuePaused" | "originConnectionId" | "purpose" | "status"
  >;
function inputChoice<Thread extends TaskChoice>(
  thread: Thread,
  execution: EnqueueThreadInputRequest["execution"] | null,
): Thread {
  return execution
    ? {
        ...thread,
        harnessInstanceId: execution.harnessInstanceId,
        modelSelection: execution.modelSelection,
        accessMode: execution.accessMode ?? thread.accessMode,
      }
    : thread;
}
function runFollowsTaskChoice(
  tx: Kysely<DatabaseSchema>,
  run: Pick<
    RunRow,
    | "accessMode"
    | "harnessInstanceId"
    | "maintenance"
    | "modelSelection"
    | "reportContext"
    | "status"
    | "voiceSessionId"
  >,
  thread: TaskChoice,
): boolean {
  if (run.maintenance) return false;
  if (run.voiceSessionId) return true;
  return (
    run.harnessInstanceId === thread.harnessInstanceId &&
    run.accessMode === modeWithinCeiling(tx, thread.accessMode) &&
    sameModelSelection(run.modelSelection, thread.modelSelection)
  );
}

/** The person sends a waiting message into the reply under way only on the task's choice. */
function canSteerInput(
  tx: Kysely<DatabaseSchema>,
  run: RunRow,
  thread: ThreadRow,
  input: Selectable<ThreadInputTable>,
  pick: Selectable<ThreadInputTable>["execution"],
): boolean {
  return (
    compatibleSteeringTarget(run.replyTarget, input) &&
    runFollowsTaskChoice(tx, run, inputChoice(thread, pick)) &&
    (!pick || runFollowsTaskChoice(tx, run, thread))
  );
}

async function conversationalReply(
  transaction: Transaction<DatabaseSchema>,
  thread: Pick<ThreadRow, "purpose">,
  replyTarget: RunRow["replyTarget"],
): Promise<boolean> {
  if (thread.purpose === "voice") return true;
  if (replyTarget?.kind !== "channel") return false;
  // The person's own direct messages to a bridge only they may speak to are a conversation with
  // them, as a reply under way; a channel or group, or anyone else, waits its turn.
  const conversation = await transaction
    .selectFrom("bridgeConversations")
    .innerJoin("agentConnections", "agentConnections.id", "bridgeConversations.bridgeId")
    .select("bridgeConversations.id")
    .where(
      "bridgeConversations.id",
      "=",
      ChannelConversationIdSchema.parse(replyTarget.conversationId),
    )
    .where("bridgeConversations.conversationType", "=", "dm")
    .where("agentConnections.bridgeSenders", "=", "owner")
    .executeTakeFirst();
  return conversation !== undefined;
}

function liveThreadAssignment(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  lock = false,
) {
  return transaction
    .selectFrom("delegations")
    .select(["id", "status", "resultRunId"])
    .where("childThreadId", "=", threadId)
    .where(runLiveAssignment())
    .$if(lock, (query) => query.forNoKeyUpdate("delegations"))
    .executeTakeFirst();
}

function exchangeInputs(
  transaction: Transaction<DatabaseSchema>,
  run: Pick<
    RunRow,
    "id" | "assignmentId" | "connectionId" | "replyTarget" | "requestedBy" | "voiceSessionId"
  >,
  threadId: ThreadId,
  state: "claimed" | "pending",
  backgroundAssignment = false,
) {
  const addressed = transaction
    .selectFrom("threadInputs")
    .where("threadInputs.threadId", "=", threadId)
    .where("threadInputs.policy", "=", "queue")
    .where("threadInputs.state", "=", state)
    .where("threadInputs.requestedBy", "=", run.requestedBy)
    // A Run takes only work of its own lineage: the task's, else the input's own connection.
    .where(
      sql<boolean>`coalesce(
        (select threads.origin_connection_id from threads where threads.id = thread_inputs.thread_id),
        thread_inputs.connection_id
      ) is not distinct from ${run.connectionId}`,
    );
  // A call stays open across turns, so anything sent to its Thread arrives now.
  if (run.voiceSessionId) return addressed;
  return addressed
    .where(
      sql<boolean>`thread_inputs.reply_target is not distinct from ${run.replyTarget === null ? null : JSON.stringify(run.replyTarget)}::jsonb`,
    )
    .where(sql<boolean>`thread_inputs.assignment_id is not distinct from ${run.assignmentId}`)
    .where((eb) =>
      eb.or([
        eb(sql<string>`thread_inputs.authority_source->>'kind'`, "in", [
          ...personAuthoritySourceKinds,
        ]),
        ...(backgroundAssignment
          ? [
              eb.and([
                eb(sql<string>`thread_inputs.authority_source->>'kind'`, "=", "platform"),
                eb.or([
                  eb(sql<string>`thread_inputs.authority_source->>'sourceRunId'`, "=", run.id),
                  eb(
                    sql<string>`thread_inputs.authority_source->>'cause'`,
                    "=",
                    "assignment-result",
                  ),
                ]),
              ]),
            ]
          : []),
      ]),
    );
}

/** The exchange's waiting messages a Run can take: those not already the seed of a Run. */
function conversationFollowUps(
  transaction: Transaction<DatabaseSchema>,
  run: Pick<
    RunRow,
    "id" | "assignmentId" | "connectionId" | "replyTarget" | "requestedBy" | "voiceSessionId"
  >,
  threadId: ThreadId,
  backgroundAssignment = false,
) {
  return exchangeInputs(transaction, run, threadId, "pending", backgroundAssignment).where(
    ({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("runs")
            .select("runs.id")
            .whereRef("runs.seedInputId", "=", "threadInputs.messageId")
            .where("runs.status", "in", nonTerminalRunStatuses),
        ),
      ),
  );
}

/**
 * Gives a Run the person's waiting messages, oldest first, up to `limit`. Each
 * whose channel authority still holds is claimed by the Run and placed after
 * what it has said; one whose authority ended is cancelled. A message `holds`
 * keeps waiting, and so does everything after it, so nothing overtakes it.
 * `handOff` makes the command each one travels by; without it the Run's own
 * dispatch carries them.
 */
async function claimFollowUps(
  transaction: Transaction<DatabaseSchema>,
  run: RunRow,
  thread: InputDeliveryThread,
  input: {
    readonly handOff?: (row: Selectable<ThreadInputTable>) => Promise<CommandRow["id"]>;
    readonly holds?: (content: readonly ContentPart[]) => boolean;
    readonly limit: number;
    readonly backgroundAssignment?: boolean;
    readonly onlyReturns?: boolean;
  },
): Promise<{
  readonly claimed: number;
}> {
  // The person's messages are a new turn on the task's choice: they join only a Run on it.
  const personMayJoin = runFollowsTaskChoice(transaction, run, thread);
  if (!personMayJoin && !input.backgroundAssignment) return { claimed: 0 };
  const barrier = await transaction
    .selectFrom("threadInputs")
    .select("queueRank")
    .where("threadId", "=", thread.id)
    .where("state", "=", "pending")
    .where("policy", "=", "queue")
    .where((eb) =>
      eb.or([
        eb("freshContext", "=", true),
        eb("editLeaseExpiresAt", ">", executionDate(transaction)),
      ]),
    )
    .orderBy("queueRank", "asc")
    .limit(1)
    .executeTakeFirst();
  const waiting = await conversationFollowUps(
    transaction,
    run,
    thread.id,
    input.backgroundAssignment,
  )
    .$if(input.onlyReturns === true, (query) =>
      query.where(sql<boolean>`thread_inputs.authority_source->>'cause' = 'assignment-result'`),
    )
    .$if(barrier !== undefined, (query) =>
      query.where("threadInputs.queueRank", "<", barrier!.queueRank),
    )
    .select("threadInputs.messageId")
    .orderBy("threadInputs.queueRank", "asc")
    .limit(input.limit)
    .execute();
  if (waiting.length === 0) return { claimed: 0 };
  let chatWaits = false;
  // Its standing, with whether it still holds the computer the Run works on, in one statement.
  const connection = run.connectionId
    ? await liveDelegatingConnection(transaction, run.requestedBy, run.connectionId, {
        computer: { environmentId: run.environmentId },
      }).catch((error: unknown) => {
        if (error instanceof OpensteerError && error.code === "not_found") return null;
        if (error instanceof OpensteerError && error.code === "forbidden") {
          chatWaits = connectionIsWaiting(error);
          return null;
        }
        throw error;
      })
    : null;
  // A paused chat's follow-ups wait for it, queued; they are not taken, and not cancelled.
  if (run.connectionId !== null && connection === null && chatWaits) return { claimed: 0 };
  const eligible =
    run.connectionId === null ||
    (connection !== null && sendEligible(connection, thread.originConnectionId));
  if (
    eligible &&
    connection &&
    run.admittedGrantRevision !== null &&
    !meetsConnectionFloor(connection, run.admittedGrantRevision, run.admittedAccessMode)
  )
    return { claimed: 0 };
  const ids = waiting.map(({ messageId }) => messageId);
  const locked = await transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("messageId", "in", ids)
    .where("state", "=", "pending")
    .orderBy("messageId", "asc")
    .forNoKeyUpdate()
    .execute();
  const contents = await transaction
    .selectFrom("messages")
    .select(["content", "id"])
    .where("id", "in", ids)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  const lockedById = new Map(locked.map((row) => [row.messageId, row]));
  const contentById = new Map(contents.map(({ content, id }) => [id, content]));

  let claimed = 0;
  for (const messageId of ids) {
    const row = lockedById.get(messageId);
    if (!row) continue;
    const staleQuestion =
      input.backgroundAssignment &&
      row.authoritySource.cause === taskQuestionCause &&
      !(await taskQuestionNoticeIsPending(transaction, messageId));
    if (staleQuestion || !eligible || !(await chatSenderMaySpeak(transaction, row))) {
      const cancelled = await transaction
        .updateTable("threadInputs")
        .set({
          cancelReason: staleQuestion ? "withdrawn" : "authority-revoked",
          state: "cancelled",
          updatedAt: new Date(),
        })
        .where("messageId", "=", messageId)
        .where("state", "=", "pending")
        .returningAll()
        .executeTakeFirstOrThrow();
      await refreshChangedInput(transaction, thread, cancelled);
      continue;
    }
    // They wait for the Run on the task's choice without holding back this Run's own results.
    if (!personMayJoin && isPersonsMessage(row)) continue;
    const pick = await inputPick(transaction, thread, row);
    if (pick && !runFollowsTaskChoice(transaction, run, inputChoice(thread, pick))) break;
    if (input.holds?.(ContentPartSchema.array().parse(contentById.get(messageId)))) break;
    const steerCommandId = input.handOff ? await input.handOff(row) : null;
    const taken = await transaction
      .updateTable("threadInputs")
      .set({
        runId: run.id,
        state: "claimed",
        steerCommandId,
        updatedAt: new Date(),
      })
      .where("messageId", "=", messageId)
      .where("state", "=", "pending")
      .returningAll()
      .executeTakeFirstOrThrow();
    await transaction
      .updateTable("messages")
      .set({
        runId: run.id,
      })
      .where("id", "=", messageId)
      .execute();
    await recordPersonWaited(transaction, run.id);
    await placeQueuedMessage(transaction, thread, messageId, run.id);
    await refreshChangedInput(transaction, thread, taken);
    claimed += 1;
  }
  return { claimed };
}

/** The image test `attachmentInputFailure` applies before an engine takes a message. */
function hasImage(content: readonly ContentPart[]): boolean {
  return content.some((part) => part.type === "artifact" && part.mediaType.startsWith("image/"));
}

/** Why a message's content cannot steer into `target` right now, or null when it can. */
function steerContentFailure(
  target: ResolvedSteerTarget,
  content: readonly ContentPart[],
): string | null {
  return (
    placeInputFailure(content, target.holder.capabilities) ??
    (target.route === "native" &&
    target.holder.driver.messageAttachments?.nativeImages?.steering !== true &&
    hasImage(content)
      ? "The selected AI engine does not support steering with images"
      : null)
  );
}

/**
 * Hands the person's waiting messages to the conversation Run answering them,
 * oldest first, the moment it can take them: as they arrive, when its engine
 * starts, and when its last open question is answered. A native engine takes
 * each at its next step; any other restarts the attempt once with all of
 * them. Nothing here retries: a refusal returns a message to the inbox, and
 * the next of those moments, or the next Run, hands it over again.
 *
 * The result Run of an early-settled Assignment also takes its own continuations
 * in the background. Native steering keeps its background work in the same attempt.
 *
 * The caller holds the Run, the Thread (`lockThreadRow`
 * fences channel authority first) and the Thread's projection parents, in the
 * order of ./lock-order.ts.
 */
export async function deliverConversationInputsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  assignmentDelivery: boolean | "result" = false,
  preloaded?: { readonly run?: RunRow; readonly thread?: InputDeliveryThread },
): Promise<{
  readonly revokedGrants: readonly RevokedRunGrant[];
}> {
  const none = {
    revokedGrants: [],
  };
  const run =
    preloaded?.run ??
    (await transaction
      .selectFrom("runs")
      .selectAll()
      .where("id", "=", runId)
      .executeTakeFirstOrThrow());
  const thread =
    preloaded?.thread ??
    (await transaction
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", run.threadId)
      .executeTakeFirstOrThrow());
  if (
    run.status !== "running" ||
    thread.inputQueuePaused ||
    thread.status === "archived" ||
    run.environmentId !== thread.environmentId
  )
    return none;
  const assignment =
    run.phase === "background" && run.assignmentId
      ? await liveThreadAssignment(transaction, thread.id)
      : undefined;
  const backgroundAssignment =
    assignment?.id === run.assignmentId && assignment?.resultRunId === run.id;
  const onlyReturns = !backgroundAssignment && assignmentDelivery === "result";
  if (
    !backgroundAssignment &&
    !onlyReturns &&
    (assignmentDelivery || !(await conversationalReply(transaction, thread, run.replyTarget)))
  )
    return none;
  const target = await resolveSteerTarget(transaction, run);
  if (target === null || ((backgroundAssignment || onlyReturns) && target.route !== "native"))
    return none;
  // Only a Runner whose drivers answer, in the same Run, a message accepted
  // while it replies is handed one. A Run an older Runner still holds from
  // before a Host upgrade answers it next, and that Run's dispatch asks for
  // the update.
  const holder = target.holder;
  if (!backgroundAssignment && !onlyReturns && !holder.capabilities.includes("steer-answer-v1"))
    return none;
  if (!(await threadExecutionIsAvailableToUser(transaction, thread.id, run.requestedBy)))
    return none;
  const route = target.route;
  let restartInterruptQueued = Boolean(target.joinExistingReplacement);
  if (route === "restart" && !restartInterruptQueued && run.bindingGeneration !== null) {
    restartInterruptQueued =
      (await transaction
        .selectFrom("commands")
        .select("id")
        .where("runId", "=", run.id)
        .where("type", "=", "run.restart")
        .where("status", "in", ["pending", "dispatched"])
        .where(sqlPayloadFlag("commands", "deferred", false))
        .where(sql<string>`payload->>'bindingGeneration'`, "=", String(run.bindingGeneration))
        .limit(1)
        .executeTakeFirst()) !== undefined;
  }
  const claimed = await claimFollowUps(transaction, run, thread, {
    backgroundAssignment: backgroundAssignment || onlyReturns,
    onlyReturns,
    handOff: async (row) => {
      const joiningRestart = route === "restart" && restartInterruptQueued;
      const payload =
        route === "native"
          ? ({
              messageId: row.messageId,
              runId: run.id,
              threadId: thread.id,
              type: "run.steer",
            } as const)
          : restartPayload(run, row.messageId);
      // Each hand-off of a message into a Run is its own command: a refused
      // one may be handed to the same Run again later.
      const previous = await transaction
        .selectFrom("commands")
        .select(({ fn }) => fn.countAll<string>().as("count"))
        .where("runId", "=", run.id)
        .where("type", "in", ["run.steer", "run.restart"])
        .where(sql<string>`payload->>'messageId'`, "=", row.messageId)
        .executeTakeFirstOrThrow();
      const command = await transaction
        .insertInto("commands")
        .values({
          actorPrincipalId: row.actorPrincipalId,
          authoritySource: row.authoritySource,
          // Commands for one Thread dispatch in creation order and their ids
          // are random, so each hand-off is stamped when it is made, not when
          // the transaction began.
          createdAt: sql<Date>`clock_timestamp()`,
          dispatcherId: null,
          environmentId: run.environmentId,
          id: createId("command"),
          idempotencyKey: `steer:${row.messageId}:${run.id}:${safeCount(previous.count)}`,
          lastError: null,
          payload: jsonValue(payload),
          requestedBy: run.requestedBy,
          runId: run.id,
          status: joiningRestart ? "succeeded" : "pending",
          threadId: thread.id,
          type: payload.type,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (route === "restart") restartInterruptQueued = true;
      if (!joiningRestart) await wakeExecutionCommands(transaction);
      return command.id;
    },
    // A picture the engine cannot take mid-turn waits for the next Run's
    // start, and so does everything after it. So does a page for a Runner
    // that cannot read one: that Run's dispatch asks for the update.
    holds: (content) => steerContentFailure(target, content) !== null,
    // A native hand-off is one command per message, bounded only by the
    // inbox; a restart's replacement starts with all of them in one dispatch.
    limit:
      route === "restart"
        ? await restartBatchCapacity(transaction, run.id)
        : threadInputMaxPendingEntries,
  });
  const revokedGrants =
    route === "restart" && claimed.claimed > 0
      ? await supersedeForRestart(transaction, run.id)
      : [];
  return { revokedGrants };
}
async function refreshChangedInput(
  transaction: Transaction<DatabaseSchema>,
  thread: Pick<ThreadRow, "environmentId" | "id">,
  row: Selectable<ThreadInputTable>,
): Promise<void> {
  return refreshInputQueue(transaction, thread.id, row.messageId);
}

/** Whether the person stopped this Run themselves, rather than a deadline or a cancelled task. */
async function runStoppedByPerson(
  database: Kysely<DatabaseSchema>,
  runId: RunId,
): Promise<boolean> {
  return (
    (await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId)
      .where("type", "=", "run.interrupt")
      .where(sql<string>`authority_source->>'kind'`, "=", "user-session")
      .limit(1)
      .executeTakeFirst()) !== undefined
  );
}

/** Whether the person stopped the Thread's newest Run themselves. */
export async function latestRunStoppedByPerson(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<boolean> {
  const latest = await database
    .selectFrom("runs")
    .select("id")
    .where("threadId", "=", threadId)
    .orderBy("runOrdinal", "desc")
    .limit(1)
    .executeTakeFirst();
  return latest !== undefined && (await runStoppedByPerson(database, latest.id));
}

/**
 * A person's message in their conversation that a hand-off into a Run they
 * stopped never delivered ends with that reply: it does not start another.
 */
async function endsWithStoppedReply(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly authoritySource: Readonly<Record<string, unknown>>;
    readonly policy: string;
    readonly runId: RunId;
    readonly threadId: ThreadId;
  },
): Promise<boolean> {
  if (!isPersonsMessage(input)) return false;
  const run = await transaction
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select(["threads.purpose", "runs.replyTarget"])
    .where("runs.id", "=", input.runId)
    .where("runs.threadId", "=", input.threadId)
    .executeTakeFirstOrThrow();
  return (
    (await conversationalReply(transaction, run, run.replyTarget)) &&
    (await runStoppedByPerson(transaction, input.runId))
  );
}

/**
 * The person stopped the conversation's reply: the follow-ups they had sent
 * for it that it has not taken end with it, and say so. A hand-off already on
 * its way to the Runner keeps its receipt; one a refusal later returns is
 * settled the same way (`endsWithStoppedReply`). Anything sent after this
 * commits is the next reply's. The caller holds the Run, Thread and
 * the Run's projection rows (`lockRunProjectionRows`).
 */
export async function settleStoppedConversationInputs(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<void> {
  const run = await transaction
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  const thread = await transaction
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", run.threadId)
    .executeTakeFirstOrThrow();
  if (run.voiceSessionId || !(await conversationalReply(transaction, thread, run.replyTarget)))
    return;
  const now = new Date();
  const currentAttempt = await transaction
    .selectFrom("runAttempts")
    .select(["dispatchedAt", "reason"])
    .where("runId", "=", run.id)
    .where("status", "=", "current")
    .executeTakeFirst();
  const replacement = await pendingReplacementAttempt(transaction, run.id);
  const restartSent = run.bindingGeneration !== null && replacement?.dispatchedAt != null;
  const currentAttemptSent = run.bindingGeneration !== null && currentAttempt?.dispatchedAt != null;
  const handed = await transaction
    .selectFrom("threadInputs")
    .innerJoin("commands", "commands.id", "threadInputs.steerCommandId")
    .select([
      "commands.id as commandId",
      "commands.status",
      "commands.type",
      "threadInputs.messageId",
    ])
    .where("threadInputs.runId", "=", run.id)
    .where("threadInputs.state", "=", "claimed")
    .where("threadInputs.policy", "=", "queue")
    .where(sql<string>`thread_inputs.authority_source->>'kind'`, "in", [
      ...personAuthoritySourceKinds,
    ])
    .where((expression) =>
      expression.or([
        expression.and([
          expression("commands.type", "=", "run.steer"),
          expression("commands.status", "=", "pending"),
          ...(currentAttemptSent ? [sqlPayloadFlag("commands", "batchedInExecute", false)] : []),
        ]),
        ...(restartSent
          ? [
              expression.and([
                expression("commands.type", "=", "run.restart"),
                sqlPayloadFlag("commands", "deferred", true),
              ]),
            ]
          : [expression("commands.type", "=", "run.restart")]),
      ]),
    )
    .execute();
  const cancelled: Selectable<ThreadInputTable>[] = [];
  if (handed.length > 0) {
    await transaction
      .updateTable("commands")
      .set({
        lastError: jsonValue({
          message: "The reply was stopped before this message reached it",
        }),
        status: "failed",
        updatedAt: now,
      })
      .where(
        "id",
        "in",
        handed.map(({ commandId }) => commandId),
      )
      .where("status", "=", "pending")
      .execute();
    cancelled.push(
      ...(await transaction
        .updateTable("threadInputs")
        .set({
          cancelReason: "stopped",
          state: "cancelled",
          updatedAt: now,
        })
        .where(
          "messageId",
          "in",
          handed.map(({ messageId }) => messageId),
        )
        .where("state", "=", "claimed")
        .returningAll()
        .execute()),
    );
  }
  cancelled.push(
    ...(await transaction
      .updateTable("threadInputs")
      .set({
        cancelReason: "stopped",
        state: "cancelled",
        updatedAt: now,
      })
      .where(
        "messageId",
        "in",
        conversationFollowUps(transaction, run, thread.id).select("threadInputs.messageId"),
      )
      .returningAll()
      .execute()),
  );
  const cancelledById = new Map(cancelled.map((row) => [row.messageId, row]));
  const order =
    cancelled.length === 0
      ? []
      : await transaction
          .selectFrom("threadInputs")
          .select("messageId")
          .where("messageId", "in", [...cancelledById.keys()])
          .orderBy("queueRank", "asc")
          .execute();

  for (const { messageId } of order)
    await refreshChangedInput(transaction, thread, cancelledById.get(messageId)!);
}

/** Each steered message has its own restart; the first one interrupts the attempt. */
function restartPayload(
  run: Pick<RunRow, "bindingGeneration" | "id" | "threadId">,
  messageId: MessageId,
) {
  if (run.bindingGeneration === null) throw new Error("A running Run has no binding");
  return {
    bindingGeneration: run.bindingGeneration,
    messageId,
    runId: run.id,
    threadId: run.threadId,
    type: "run.restart",
  } as const;
}

/**
 * Replaces the attempt a restart interrupts, unless a replacement is already
 * waiting, and ends its tools now. Attempts and grants rank after the steered
 * input, so this is the steer's last write.
 */
export async function supersedeForRestart(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<readonly RevokedRunGrant[]> {
  await supersedeCurrentAttempt(transaction, runId);
  return revokeRunGrants(transaction, [runId], "superseded");
}

/** Promotion preserves the message, original queue intent, and send fingerprint. */
export async function steerThreadInputInTransaction(
  transaction: Transaction<DatabaseSchema>,
  request: SteerThreadInputRequest,
): Promise<EnqueuedThreadInput> {
  requireBoundedIdentity(request.idempotencyKey, "Steer idempotency key", 255);
  await lockCommandIdempotency(transaction, request.requestedBy, request.idempotencyKey);
  const run = await transaction
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", request.expectedRunId)
    .where("threadId", "=", request.threadId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!run)
    throw new OpensteerError({
      code: "conflict",
      message: "The target Run is no longer available",
    });
  await lockInputQueueProjection(transaction, request.threadId);
  await requirePersonalOwner(transaction, request.requestedBy);
  const thread = await transaction
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", request.threadId)
    .executeTakeFirstOrThrow();
  await requireExecutionEnvironmentAccess(
    transaction,
    thread.environmentId,
    request.requestedBy,
    "Only the execution owner can steer this Thread",
  );
  await assertPersonMayContinue(transaction, request.requestedBy, thread.originConnectionId);
  const row = await transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("messageId", "=", request.messageId)
    .where("threadId", "=", thread.id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const lineage = request.authority
    ? await threadCallerLineageId(transaction, request.authority)
    : null;
  if (
    !row ||
    !canManageQueuedInput(row, request) ||
    (lineage !== null &&
      (run.connectionId !== lineage ||
        row.connectionId !== lineage ||
        row.authoritySource.kind === "user-session"))
  )
    throw new OpensteerError({
      code: "forbidden",
      message: "Only your own queued messages can be steered",
    });
  const existing = await transaction
    .selectFrom("commands")
    .selectAll()
    .where("requestedBy", "=", request.requestedBy)
    .where("idempotencyKey", "=", request.idempotencyKey)
    .executeTakeFirst();
  if (existing) {
    const replayed = existing.payload as Readonly<Record<string, unknown>>;
    if (
      (existing.type !== "run.steer" && existing.type !== "run.restart") ||
      replayed.runId !== request.expectedRunId ||
      replayed.threadId !== request.threadId ||
      replayed.messageId !== request.messageId
    )
      throw idempotencyConflict(request.idempotencyKey);
    return replayThreadInput(transaction, row);
  }
  assertInputLease(transaction, row, row.editLeaseId ?? undefined, request.sessionId);
  if (row.freshContext)
    throw new OpensteerError({
      code: "bad_request",
      message: "A fresh-context input must start its own Run and cannot be steered.",
    });
  // A stopped or cancelled Run keeps running until its Runner winds it down,
  // but it takes nothing new.
  const target = await resolveSteerTarget(transaction, run);
  if (
    target === null ||
    thread.inputQueuePaused ||
    thread.status === "archived" ||
    run.requestedBy !== request.requestedBy ||
    run.environmentId !== thread.environmentId ||
    !canSteerInput(transaction, run, thread, row, await inputPick(transaction, thread, row)) ||
    !(await threadExecutionIsAvailableToUser(transaction, thread.id, request.requestedBy))
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "This Run cannot accept steering. Your message remains queued.",
    });
  }
  const pendingMessage = await transaction
    .selectFrom("messages")
    .select("content")
    .where("id", "=", row.messageId)
    .executeTakeFirstOrThrow();
  const contentFailure = steerContentFailure(
    target,
    ContentPartSchema.array().parse(pendingMessage.content),
  );
  if (contentFailure)
    throw new OpensteerError({
      code: "conflict",
      message: contentFailure,
    });
  const reserved = await transaction
    .selectFrom("runs")
    .select("id")
    .where("seedInputId", "=", row.messageId)
    .where("status", "in", nonTerminalRunStatuses)
    .executeTakeFirst();
  if (row.policy !== "queue" || row.state !== "pending" || row.steerCommandId !== null || reserved)
    throw new OpensteerError({
      code: "conflict",
      message: "This message is no longer waiting in the queue",
    });
  const spec = steerCommandSpec(target, run, row.messageId);
  const command = await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId: row.actorPrincipalId,
      authoritySource: queueEditSource(request, row),
      dispatcherId: null,
      environmentId: run.environmentId,
      id: createId("command"),
      idempotencyKey: request.idempotencyKey,
      lastError: null,
      payload: jsonValue(spec.payload),
      requestedBy: request.requestedBy,
      runId: run.id,
      status: spec.status,
      threadId: thread.id,
      type: spec.type,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  if (spec.wake) await wakeExecutionCommands(transaction);
  const promoted = await transaction
    .updateTable("threadInputs")
    .set({
      ...clearInputLease,
      state: "claimed",
      runId: run.id,
      steerCommandId: command.id,
      updatedAt: new Date(),
    })
    .where("messageId", "=", row.messageId)
    .returningAll()
    .executeTakeFirstOrThrow();
  if (row.editLeaseExpiresAt) await wakeRequestDeadlines(transaction);
  await transaction
    .updateTable("messages")
    .set({
      runId: run.id,
    })
    .where("id", "=", row.messageId)
    .execute();
  await recordPersonWaited(transaction, run.id);
  await placeQueuedMessage(transaction, thread, row.messageId, run.id);
  await refreshInputQueue(transaction, thread.id, promoted.messageId);
  const revokedGrants = spec.supersede ? await supersedeForRestart(transaction, run.id) : [];
  return {
    ...(await replayThreadInput(transaction, promoted)),
    revokedGrants,
    wasDuplicate: false,
  };
}

/**
 * Moves one of the reader's own waiting messages to just before another
 * waiting message, or to the back of the queue. Only the order changes: the
 * ranks the queue already holds are handed out again in the new order, so
 * work sent afterwards still lands behind all of it. A neighbour that has
 * left the queue is refused rather than guessed at, because the place the
 * person chose no longer exists.
 */
export async function moveThreadInputInTransaction(
  transaction: Transaction<DatabaseSchema>,
  request: MoveThreadInputRequest,
): Promise<MovedThreadInput> {
  requireBoundedIdentity(request.idempotencyKey, "Move idempotency key", 255);
  await lockCommandIdempotency(transaction, request.requestedBy, request.idempotencyKey);
  const observed = await transaction
    .selectFrom("threads")
    .where("id", "=", request.threadId)
    .executeTakeFirst();
  if (!observed)
    throw new OpensteerError({
      code: "not_found",
      message: "Task not found",
    });
  await lockInputQueueProjection(transaction, request.threadId);
  const thread = await transaction
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", request.threadId)
    .executeTakeFirstOrThrow();
  const row = await transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("messageId", "=", request.messageId)
    .where("threadId", "=", thread.id)
    .executeTakeFirst();
  if (!row || !canManageQueuedInput(row, request))
    throw new OpensteerError({
      code: "forbidden",
      message: "Only your own queued messages can be moved",
    });
  const payload = {
    type: "thread.input.move",
    threadId: request.threadId,
    messageId: request.messageId,
    beforeMessageId: request.beforeMessageId,
  } as const;
  const existing = await findCommandByIdempotency(
    transaction,
    request.requestedBy,
    request.idempotencyKey,
  );
  if (existing) {
    if (!isDeepStrictEqual(existing.payload, payload))
      throw idempotencyConflict(request.idempotencyKey);
    return { wasDuplicate: true };
  }
  assertInputLease(transaction, row, row.editLeaseId ?? undefined, request.sessionId);
  if (thread.status === "archived")
    throw new OpensteerError({
      code: "conflict",
      message: "Archived tasks cannot run",
    });
  const waiting = (await waitingThreadInputs(transaction, thread.id)).filter(
    (row) => row.state === "pending",
  );
  const moving = waiting.find((input) => input.messageId === request.messageId);
  const before =
    request.beforeMessageId === null
      ? null
      : waiting.find((input) => input.messageId === request.beforeMessageId);
  if (!moving || before === undefined)
    throw new OpensteerError({
      code: "conflict",
      message: "This message is no longer waiting in the queue",
    });
  // Nothing dispatches this command; the row exists so a retry with the same
  // key replays the move instead of applying it over a newer arrangement.
  await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId: row.actorPrincipalId,
      authoritySource: queueEditSource(request),
      dispatcherId: null,
      environmentId: thread.environmentId,
      id: createId("command"),
      idempotencyKey: request.idempotencyKey,
      lastError: null,
      payload: jsonValue(payload),
      requestedBy: request.requestedBy,
      runId: null,
      status: "succeeded",
      threadId: thread.id,
      type: payload.type,
    })
    .execute();
  await transaction
    .selectFrom("threadInputs")
    .select("messageId")
    .where(
      "messageId",
      "in",
      waiting.map(({ messageId }) => messageId),
    )
    .orderBy("messageId", "asc")
    .forNoKeyUpdate()
    .execute();
  for (const [index, input] of moveQueueItem(waiting, moving, before).entries()) {
    const rank = waiting[index]!.queueRank;
    if (input.queueRank === rank) continue;
    await transaction
      .updateTable("threadInputs")
      .set({
        queueRank: rank,
        updatedAt: new Date(),
      })
      .where("messageId", "=", input.messageId)
      .execute();
  }
  await refreshInputQueue(transaction, thread.id);
  const advanced = await advanceThreadQueue(transaction, thread);
  return { ...advanced, wasDuplicate: false };
}

/**
 * Withdrawal retires the queue entry and keeps the Message in the durable
 * ledger: a person takes back what they said before a Run hears it, they do
 * not unsay it. The Deployment snapshot omits the Message so a reconnecting
 * conversation never seeds it as sent.
 */
export async function cancelThreadInputInTransaction(
  transaction: Transaction<DatabaseSchema>,
  request: CancelThreadInputRequest,
): Promise<CancelledThreadInput> {
  requireBoundedIdentity(request.idempotencyKey, "Cancel idempotency key", 255);
  await lockCommandIdempotency(transaction, request.requestedBy, request.idempotencyKey);
  const observed = await transaction
    .selectFrom("threads")
    .where("id", "=", request.threadId)
    .executeTakeFirst();
  if (!observed)
    throw new OpensteerError({
      code: "not_found",
      message: "Task not found",
    });
  await lockInputQueueProjection(transaction, request.threadId);
  const thread = await transaction
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", request.threadId)
    .executeTakeFirstOrThrow();
  const row = await transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("messageId", "=", request.messageId)
    .where("threadId", "=", thread.id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!row || !canManageQueuedInput(row, request))
    throw new OpensteerError({
      code: "forbidden",
      message: "Only your own queued messages can be cancelled",
    });
  const payload = {
    type: "thread.input.cancel",
    threadId: request.threadId,
    messageId: request.messageId,
  } as const;
  const existing = await findCommandByIdempotency(
    transaction,
    request.requestedBy,
    request.idempotencyKey,
  );
  if (existing) {
    if (!isDeepStrictEqual(existing.payload, payload))
      throw idempotencyConflict(request.idempotencyKey);
    return { input: threadInputFromRow(row), wasDuplicate: true };
  }
  assertInputLease(transaction, row, row.editLeaseId ?? undefined, request.sessionId);
  if (thread.status === "archived")
    throw new OpensteerError({
      code: "conflict",
      message: "Archived tasks cannot run",
    });
  const reserved = await transaction
    .selectFrom("runs")
    .select("id")
    .where("seedInputId", "=", row.messageId)
    .where("status", "in", nonTerminalRunStatuses)
    .executeTakeFirst();
  if (row.policy !== "queue" || row.state !== "pending" || row.steerCommandId !== null || reserved)
    throw new OpensteerError({
      code: "conflict",
      message: "This message is no longer waiting in the queue",
    });
  // Nothing dispatches this command; the row exists so a retry with the same
  // key replays the withdrawal instead of finding the input already gone.
  await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId: row.actorPrincipalId,
      authoritySource: queueEditSource(request),
      dispatcherId: null,
      environmentId: thread.environmentId,
      id: createId("command"),
      idempotencyKey: request.idempotencyKey,
      lastError: null,
      payload: jsonValue(payload),
      requestedBy: request.requestedBy,
      runId: null,
      status: "succeeded",
      threadId: thread.id,
      type: payload.type,
    })
    .execute();
  const cancelled = await transaction
    .updateTable("threadInputs")
    .set({
      ...clearInputLease,
      cancelReason: "withdrawn",
      state: "cancelled",
      updatedAt: new Date(),
    })
    .where("messageId", "=", row.messageId)
    .returningAll()
    .executeTakeFirstOrThrow();
  const input = threadInputFromRow(cancelled);
  if (row.editLeaseExpiresAt) await wakeRequestDeadlines(transaction);
  await refreshInputQueue(transaction, thread.id, input.messageId);
  const advanced = await advanceThreadQueue(transaction, thread);
  return { ...advanced, input, wasDuplicate: false };
}

/** Stop withdraws the agent's waiting work. A reserved seed ends with its Run. */
export async function cancelAgentInputs(
  database: Kysely<DatabaseSchema>,
  connectionIds: readonly string[],
  stoppedAt: Date,
) {
  const pending = (tx: Kysely<DatabaseSchema>) =>
    tx
      .selectFrom("threadInputs")
      .where("connectionId", "in", connectionIds)
      .where("state", "=", "pending")
      .where("policy", "=", "queue")
      .where(sql<boolean>`authority_source->>'kind' is distinct from 'user-session'`);
  const tasks = await pending(database).select("threadId").distinct().orderBy("threadId").execute();
  // Each queue starts again at Runs in the lock order, after the connection commit.
  for (const { threadId } of tasks)
    await commitPersonalMutation(database, async (tx) => {
      const held = await tx
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", connectionIds[0]!)
        .where("stoppedAt", "=", stoppedAt)
        .where("revokedAt", "is", null)
        .forShare()
        .executeTakeFirst();
      if (!held) return;
      const thread = await lockInputQueueProjection(tx, threadId);
      const rows = await tx
        .updateTable("threadInputs")
        .set({
          ...clearInputLease,
          cancelReason: "stopped",
          state: "cancelled",
          updatedAt: new Date(),
        })
        .where("messageId", "in", pending(tx).select("messageId").where("threadId", "=", threadId))
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("runs")
                .select("id")
                .whereRef("seedInputId", "=", "threadInputs.messageId")
                .where("status", "in", nonTerminalRunStatuses),
            ),
          ),
        )
        .returning("messageId")
        .execute();
      for (const { messageId } of rows) await refreshInputQueue(tx, threadId, messageId);
      if (!thread.originConnectionId && rows.length) await ensureQueuedRun(tx, thread);
    });
}

/**
 * Disconnect cancels any waiting or awaiting-approval input of an ended connection — even when
 * its task is paused, done, archived, or holds an edit lease — and defers invalid provider
 * sessions so one broken task never stalls cleanup of the connection.
 */
export async function cancelDisconnectedThreadInputInTransaction(
  transaction: Transaction<DatabaseSchema>,
  request: { readonly threadId: ThreadId; readonly messageId: MessageId },
): Promise<{ readonly revokedGrants: readonly RevokedRunGrant[] }> {
  const observed = await transaction
    .selectFrom("threads")
    .select("id")
    .where("id", "=", request.threadId)
    .executeTakeFirst();
  if (!observed) return { revokedGrants: [] };
  const thread = await lockInputQueueProjection(transaction, request.threadId);
  const row = await transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("messageId", "=", request.messageId)
    .where("threadId", "=", thread.id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const state: string | undefined = row?.state;
  if (!row || (state !== "pending" && state !== "awaiting-approval") || row.runId !== null)
    return { revokedGrants: [] };
  const reserved = await transaction
    .selectFrom("runs")
    .select("id")
    .where("seedInputId", "=", row.messageId)
    .where("status", "in", nonTerminalRunStatuses)
    .executeTakeFirst();
  if (reserved) return { revokedGrants: [] };
  const cancelled = await transaction
    .updateTable("threadInputs")
    .set({
      ...clearInputLease,
      cancelReason: "authority-revoked",
      state: "cancelled",
      updatedAt: new Date(),
    })
    .where("messageId", "=", row.messageId)
    .where(sql<boolean>`state in ('pending', 'awaiting-approval')`)
    .returningAll()
    .executeTakeFirst();
  if (!cancelled) return { revokedGrants: [] };
  if (row.editLeaseExpiresAt) await wakeRequestDeadlines(transaction);
  await refreshInputQueue(transaction, thread.id, cancelled.messageId);
  await ensureQueuedRun(transaction, thread);
  const active = await transaction
    .selectFrom("runs")
    .select("id")
    .where("threadId", "=", thread.id)
    .where("status", "=", "running")
    .executeTakeFirst();
  const handed = active
    ? await deliverConversationInputsInTransaction(transaction, active.id)
    : { revokedGrants: [] };
  return { revokedGrants: handed.revokedGrants };
}
/** The reports a Run reads when it starts, oldest first, and how many wait for one like it. */
export async function reportsForRun(
  transaction: Transaction<DatabaseSchema>,
  run: Pick<RunRow, "connectionId" | "replyTarget" | "requestedBy" | "threadId">,
  throughSequence: string,
): Promise<{ readonly reportIds: readonly MessageId[]; readonly totalEligible: number }> {
  const eligible = transaction
    .selectFrom("threadInputs")
    .innerJoin("messages", "messages.id", "threadInputs.messageId")
    .where("threadInputs.threadId", "=", run.threadId)
    .where("threadInputs.policy", "=", "report")
    .where("threadInputs.state", "in", ["pending", "unknown"])
    .where("threadInputs.requestedBy", "=", run.requestedBy)
    .where(
      sql<boolean>`thread_inputs.reply_target is not distinct from ${run.replyTarget === null ? null : JSON.stringify(run.replyTarget)}::jsonb`,
    )
    // A Run reads only the reports of work done under its own lineage.
    .where(sql<boolean>`thread_inputs.connection_id is not distinct from ${run.connectionId}`)
    .where("messages.sequence", "<=", throughSequence);
  const total = await eligible
    .select(({ fn }) => fn.countAll<string>().as("count"))
    .executeTakeFirstOrThrow();
  const totalEligible = safeCount(total.count);
  const reportIds: MessageId[] = [];
  let bytes = 2; // JSON array delimiters.
  let afterSequence = "-1";
  selection: while (totalEligible > 0 && reportIds.length < threadReportBatchMaxEntries) {
    const candidates = await eligible
      .selectAll("messages")
      .where("messages.sequence", ">", afterSequence)
      .orderBy("messages.sequence", "asc")
      .limit(threadReportBatchMaxEntries)
      .execute();
    if (candidates.length === 0) break;
    for (const candidate of candidates) {
      afterSequence = String(candidate.sequence);
      const candidateBytes =
        Buffer.byteLength(JSON.stringify(messageFromRow(candidate)), "utf8") + 1;
      if (bytes + candidateBytes > threadReportBatchMaxSerializedBytes) break selection;
      reportIds.push(candidate.id);
      bytes += candidateBytes;
      if (reportIds.length === threadReportBatchMaxEntries) break selection;
    }
  }
  return { reportIds, totalEligible };
}
export async function claimRunInputBatch(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  preloaded?: {
    readonly run?: RunRow;
    readonly thread?: ThreadRow;
    readonly deferThreadProject?: boolean;
  },
): Promise<void> {
  let run =
    preloaded?.run ??
    (await transaction
      .selectFrom("runs")
      .selectAll()
      .where("id", "=", runId)
      .executeTakeFirstOrThrow());
  let thread: ThreadRow;
  if (preloaded?.thread) {
    thread = preloaded.thread;
  } else {
    await lockThreadRow(transaction, run.threadId);
    thread = await transaction
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", run.threadId)
      .executeTakeFirstOrThrow();
  }
  if (thread.inputQueuePaused)
    throw new OpensteerError({
      code: "conflict",
      message: "The task queue is paused",
    });
  if (run.reportContext !== null) {
    // Claimed before and not sent. It keeps that claim unless its task went to another account.
    const left =
      !run.maintenance &&
      (await transaction
        .selectFrom("providerSessions")
        .select("id")
        .where("id", "=", run.providerSessionId)
        .where("harnessInstanceId", "!=", thread.harnessInstanceId)
        .where(({ exists, not, selectFrom }) =>
          not(exists(selectFrom("runAttempts").select("id").where("runId", "=", runId))),
        )
        .executeTakeFirst());
    if (!left) return;
    // What was parked to reach the first account's engine later waits as an ordinary message again.
    const parked = await transaction
      .updateTable("commands")
      .set({
        lastError: jsonValue({ message: "The task went to another AI account" }),
        status: "failed",
        updatedAt: new Date(),
      })
      .where("runId", "=", run.id)
      .where("status", "=", "pending")
      .where("type", "in", ["run.steer", "run.restart"])
      .where((eb) => eb.not(sqlIsBatchedExecuteSteer("commands")))
      .returning("id")
      .execute();
    // An account picked with the message was the task's choice then, and is no longer.
    const returned = await transaction
      .updateTable("threadInputs")
      .set({
        execution: null,
        policy: sql`case when policy = 'steer' then 'queue' else policy end`,
        runId: null,
        state: "pending",
        steerCommandId: null,
        updatedAt: new Date(),
      })
      .where("runId", "=", run.id)
      .where("state", "=", "claimed")
      .where((eb) =>
        eb.or([
          eb("steerCommandId", "is", null),
          ...parked.map(({ id }) => eb("steerCommandId", "=", id)),
        ]),
      )
      .returning("messageId")
      .execute();
    for (const { messageId } of returned) {
      await transaction
        .updateTable("messages")
        .set({ runId: null })
        .where("id", "=", messageId)
        .execute();
      await refreshInputQueue(transaction, run.threadId, messageId);
    }
  }
  const seed = await transaction
    .selectFrom("threadWorkInputs")
    .innerJoin("messages", "messages.id", "threadWorkInputs.messageId")
    .selectAll("threadWorkInputs")
    .select("messages.sequence as seedSequence")
    .where("threadWorkInputs.messageId", "=", run.seedInputId)
    .where("threadWorkInputs.threadId", "=", run.threadId)
    .where("threadWorkInputs.state", "=", "pending")
    .executeTakeFirst();
  if (!seed)
    throw new OpensteerError({
      code: "conflict",
      message: "A Run must start with its queued work item",
    });
  // A Run works for its task's lineage, else its seed's connection; a Run that disagrees with
  // its own seed is refused here, never started as the person's work.
  if ((thread.originConnectionId ?? seed.connectionId) !== run.connectionId)
    throw new OpensteerError({
      code: "conflict",
      reason: "run-lineage-mismatch",
      message: "This Run does not match the work it was queued for, so it was not started.",
    });

  if (run.maintenance) {
    if (run.providerSessionId !== run.maintenance.providerSessionId || seed.freshContext)
      throw new OpensteerError({ code: "conflict", message: "Compaction session changed" });
    const session = await transaction
      .selectFrom("providerSessions")
      .select(["active", "providerSessionReference"])
      .where("id", "=", run.maintenance.providerSessionId)
      .executeTakeFirst();
    if (!session?.active || !session.providerSessionReference)
      throw new OpensteerError({
        code: "conflict",
        message: "Compaction requires its existing native session",
      });
    const claimed = await transaction
      .updateTable("threadInputs")
      .set({ runId, state: "claimed", updatedAt: new Date() })
      .where("messageId", "=", seed.messageId)
      .where("state", "=", "pending")
      .returningAll()
      .executeTakeFirstOrThrow();
    await transaction
      .updateTable("messages")
      .set({ runId })
      .where("id", "=", seed.messageId)
      .execute();
    await transaction
      .updateTable("runs")
      .set({
        initialContext: null,
        reportContext: jsonValue({ messageIds: [], omittedCount: 0, throughSequence: null }),
      })
      .where("id", "=", runId)
      .execute();
    await refreshChangedInput(transaction, thread, claimed);
    return;
  }
  // Asked here, under the lock the choice is written under: whose the chat is may have changed.
  const pick = await inputPick(transaction, thread, seed);
  const choice = await startRunOnTaskChoice(transaction, run, thread, {
    freshContext: seed.freshContext,
    pick,
  });
  thread = inputChoice(thread, pick);
  run = choice.run;
  // The Thread lock defines one snapshot for both first dispatch and retries.
  // Reports share delivery receipts with work, but never enter the work view.
  const throughSequence = (BigInt(thread.nextMessageSequence) - 1n).toString();
  const { reportIds, totalEligible } = await reportsForRun(transaction, run, throughSequence);
  const selected = [seed.messageId, ...reportIds];
  const now = new Date();
  const claimed = await transaction
    .updateTable("threadInputs")
    .set({
      runId,
      state: "claimed",
      updatedAt: now,
    })
    .where("messageId", "in", selected)
    .where("state", "in", ["pending", "unknown"])
    .returningAll()
    .execute();
  if (claimed.length !== selected.length)
    throw new OpensteerError({
      code: "conflict",
      message: "Run context changed while claiming",
    });
  await transaction
    .updateTable("messages")
    .set({
      runId,
    })
    .where("id", "in", selected)
    .execute();
  if (!run.personWaited) await recordPersonWaited(transaction, runId);
  let initialContext: RunInitialContext | null = null;
  let executionChange = choice.executionChange;
  if (!seed.freshContext && run.providerSessionId) {
    const priorAccepted = await transaction
      .selectFrom("runs")
      .select(["modelSelection", "harnessInstanceId"])
      .where("providerSessionId", "=", run.providerSessionId)
      .where("id", "!=", run.id)
      .where("startedAt", "is not", null)
      .orderBy("runOrdinal", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!priorAccepted || choice.returnedAfter !== undefined) {
      // Its own seed is not fresh here, so a first Run has no boundary behind it.
      const boundary = run.runOrdinal === 0 ? null : await freshContextBoundary(transaction, run);
      initialContext = await computeFreshSessionInitialContext(transaction, {
        threadId: run.threadId,
        seedSequence: seed.seedSequence,
        runOrdinal: run.runOrdinal,
        boundary,
        afterRunOrdinal: choice.returnedAfter,
      });
    } else if (priorAccepted.harnessInstanceId === run.harnessInstanceId && choice.model) {
      const previous = priorAccepted.modelSelection;
      const current = run.modelSelection;
      const modelChanged =
        previous.modelId !== current.modelId || previous.providerId !== current.providerId;
      const effort = modelEffortLabel(choice.model, current.options);
      const changedEffort = effort && effort !== modelEffortLabel(choice.model, previous.options);
      if (modelChanged || changedEffort)
        executionChange = {
          kind: "model",
          ...(modelChanged ? { model: utf8Prefix(choice.model.displayName, 160) } : {}),
          ...(changedEffort ? { effort: utf8Prefix(effort, 80) } : {}),
        };
    }
  }
  if (thread.forkAfterMessageId) {
    if (initialContext && !run.connectionId && !run.assignmentId)
      initialContext = { ...initialContext, forkAfterMessageId: thread.forkAfterMessageId };
    await transaction
      .updateTable("threads")
      .set({ forkAfterMessageId: null })
      .where("id", "=", thread.id)
      .execute();
  }
  await transaction
    .updateTable("runs")
    .set({
      initialContext: initialContext ? jsonValue(initialContext) : null,
      reportContext: jsonValue({
        ...(executionChange ? { executionChange } : {}),
        messageIds: reportIds,
        omittedCount: totalEligible - reportIds.length,
        throughSequence,
      }),
    })
    .where("id", "=", runId)
    .execute();
  const refreshOptions = preloaded?.deferThreadProject ? { skipProject: true } : undefined;
  for (const row of claimed)
    await refreshInputQueue(transaction, run.threadId, row.messageId, refreshOptions);
  if (!run.maintenance && (await conversationalReply(transaction, thread, run.replyTarget))) {
    const batched = await queuedBatchInputCount(transaction, runId, seed.messageId);
    await claimConversationBatch(transaction, runId, Math.max(0, runExecuteInputsMax - batched), {
      run,
      thread,
    });
  }
}

/**
 * A conversation's dispatch takes the person's other waiting messages along
 * with the one it starts with, so what they sent before the engine could
 * start arrives as one turn rather than one reply each. Bounded by what one
 * dispatch carries. The caller holds the claim's prefix through the Thread's
 * inputs (`lockRunProjectionRows`).
 */
export async function claimConversationBatch(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  capacity: number,
  preloaded?: { readonly run?: RunRow; readonly thread?: ThreadRow },
): Promise<void> {
  if (capacity <= 0) return;
  const run =
    preloaded?.run ??
    (await transaction
      .selectFrom("runs")
      .selectAll()
      .where("id", "=", runId)
      .executeTakeFirstOrThrow());
  if (run.maintenance) return;
  const thread =
    preloaded?.thread ??
    (await transaction
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", run.threadId)
      .executeTakeFirstOrThrow());
  if (!(await conversationalReply(transaction, thread, run.replyTarget))) return;
  await claimFollowUps(transaction, run, thread, {
    limit: capacity,
  });
}

/**
 * A conversation an earlier Host paused on Stop. A conversation no longer
 * pauses, and nothing would show its Resume, so startup settles it once in
 * the conversation's own terms: what the person sent for the reply they
 * stopped ends with it ("stopped"), and what tasks, Triggers and other agents
 * left for that reply stays as context for the person's next turn (a report)
 * rather than running now or being dropped. No Run waits behind such a pause:
 * a queued Run is never created while a Thread is paused, and Stop ends one
 * that no Runner holds.
 * Settling an unpaused conversation does nothing.
 */
export async function settlePausedConversation(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
): Promise<void> {
  await lockThreadRow(transaction, threadId);
  await lockRunProjectionRows(transaction, {
    runIds: [],
    threadIds: [threadId],
  });
  const thread = await transaction
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", threadId)
    .executeTakeFirstOrThrow();
  if (thread.purpose !== "voice" || !thread.inputQueuePaused) return;
  const now = new Date();

  const held = await transaction
    .selectFrom("threadInputs")
    .select(["authoritySource", "messageId", "queueRank"])
    .where("threadId", "=", threadId)
    .where("policy", "=", "queue")
    .where("state", "=", "pending")
    .orderBy("queueRank", "asc")
    .execute();
  for (const row of held) {
    const settled = await transaction
      .updateTable("threadInputs")
      .set(
        isPersonsMessage({
          authoritySource: row.authoritySource,
          policy: "queue",
        })
          ? {
              cancelReason: "stopped",
              state: "cancelled",
              updatedAt: now,
            }
          : {
              policy: "report",
              updatedAt: now,
            },
      )
      .where("messageId", "=", row.messageId)
      .where("state", "=", "pending")
      .returningAll()
      .executeTakeFirstOrThrow();
    await refreshChangedInput(transaction, thread, settled);
  }
  await transaction
    .updateTable("threads")
    .set({
      inputQueuePaused: false,
      inputQueuePausedBy: null,
      updatedAt: now,
    })
    .where("id", "=", threadId)
    .execute();
  await refreshInputQueue(transaction, threadId);
  await publishRunQueue(transaction, threadId);
  await projectThreadState(transaction, threadId, now);
}

/** What a restart's replacement attempt can still take along when it is dispatched. */
export async function restartBatchCapacity(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<number> {
  return runExecuteInputsMax - (await restartInputCount(transaction, runId));
}
export async function settleSteer(
  transaction: Transaction<DatabaseSchema>,
  commandId: CommandRow["id"],
  outcome: "failed" | "unknown",
  reason: string,
  reasonCode?: string,
  pendingOnly = false,
): Promise<void> {
  const observed = await transaction
    .selectFrom("commands")
    .innerJoin("threadInputs", "threadInputs.steerCommandId", "commands.id")
    .innerJoin("threads", "threads.id", "threadInputs.threadId")
    .select([
      "commands.id as commandId",
      "commands.payload",
      "commands.runId",
      "threadInputs.authoritySource",
      "threadInputs.causalChainId",
      "threadInputs.messageId",
      "threadInputs.policy",
      "threads.environmentId",
      "threads.id as threadId",
      "threads.purpose",
    ])
    .where("commands.id", "=", commandId)
    .where("commands.type", "=", "run.steer")
    .executeTakeFirst();
  // Batched execute steers are delivered and settled exclusively with their Run's
  // `run.execute` batch, never refused or requeued independently.
  if (!observed?.runId || isBatchedExecuteSteerPayload(observed.payload)) return;
  // Every path that settles delivery against a Run takes the same global
  // order.  In particular, an RPC acknowledgement must never hold Command
  // while a terminal Runner event holds Run and waits for that Command.
  const run = await transaction
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", observed.runId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!run) return;
  await lockThreadRow(transaction, observed.threadId);
  // A refusal can return the hand-offs behind this one as well.
  await lockRunProjectionRows(transaction, {
    runIds: [run.id],
    commandIds: [commandId],
    threadIds: [observed.threadId],
  });
  const command = await transaction
    .selectFrom("commands")
    .select(["id", "status"])
    .where("id", "=", commandId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const runEnded = !nonTerminalRunStatuses.some((status) => status === run.status);
  const settlesUnknown = outcome === "unknown" || (!pendingOnly && runEnded);
  const acceptableStatus =
    command !== undefined &&
    (command.status === "pending" ||
      (!pendingOnly &&
        (command.status === "dispatched" || (command.status === "unknown" && settlesUnknown))));
  if (!acceptableStatus) return;
  const now = new Date();
  // A refusal proves the message never reached a reply the person stopped.
  const stopped =
    outcome === "failed" &&
    (await endsWithStoppedReply(transaction, {
      authoritySource: observed.authoritySource,
      policy: observed.policy,
      runId: observed.runId,
      threadId: observed.threadId,
    }));
  await transaction
    .updateTable("commands")
    .set({
      lastError: jsonValue({ message: reason.trim().slice(0, 500) || "Steer was refused" }),
      status: outcome,
      updatedAt: now,
    })
    .where("id", "=", commandId)
    .execute();
  const inputRow = await transaction
    .updateTable("threadInputs")
    .set(
      stopped
        ? {
            cancelReason: "stopped",
            state: "cancelled",
            updatedAt: now,
          }
        : outcome === "failed"
          ? // A message for a Run that has ended (as one held for a paused chat may find it)
            // goes back to its task's queue, to start the next Run.
            observed.policy === "queue" || reasonCode === "request-pending" || runEnded
            ? {
                cancelReason: null,
                state: "pending",
                policy: reasonCode === "request-pending" || runEnded ? "queue" : observed.policy,
                runId: null,
                steerCommandId: null,
                updatedAt: now,
              }
            : {
                cancelReason: "steer-refused",
                state: "cancelled",
                updatedAt: now,
              }
          : {
              cancelReason: null,
              state: "unknown",
              updatedAt: now,
            },
    )
    .where("messageId", "=", observed.messageId)
    .where("state", "in", settlesUnknown ? ["claimed", "unknown"] : ["claimed"])
    .returningAll()
    .executeTakeFirst();
  if (!inputRow) return;
  if (inputRow.state === "pending") {
    await transaction
      .updateTable("messages")
      .set({
        runId: null,
      })
      .where("id", "=", inputRow.messageId)
      .execute();
  }
  const input = threadInputFromRow(inputRow);
  await refreshInputQueue(transaction, observed.threadId, input.messageId);
  if (
    inputRow.state === "pending" &&
    isPersonsMessage(observed) &&
    (await conversationalReply(transaction, observed, run.replyTarget))
  )
    await returnHandOffsBehind(transaction, commandId, run, observed);
  if (inputRow.state === "pending" && runEnded) {
    const thread = await transaction
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", observed.threadId)
      .executeTakeFirst();
    if (thread) await ensureQueuedRun(transaction, thread, { parentsLocked: true });
  }
}

/**
 * A person's message a Run refused waits for the next moment it can be handed
 * over, and so does every later one from the same exchange that was handed to
 * that Run but not yet sent: one control command per Thread is in flight at a
 * time, so those provably never reached the Runner. The next hand-off, or the
 * next Run, takes them all again in the order they were sent.
 */
async function returnHandOffsBehind(
  transaction: Transaction<DatabaseSchema>,
  refusedCommandId: CommandRow["id"],
  run: RunRow,
  thread: Pick<ThreadRow, "environmentId"> & {
    readonly threadId: ThreadId;
  },
): Promise<void> {
  const behind = await exchangeInputs(transaction, run, thread.threadId, "claimed")
    .innerJoin("commands", "commands.id", "threadInputs.steerCommandId")
    .select(["commands.id as commandId", "threadInputs.messageId"])
    .where("threadInputs.runId", "=", run.id)
    .where("commands.type", "=", "run.steer")
    .where("commands.status", "=", "pending")
    .where(
      sql<boolean>`(commands.created_at, commands.id) > (select created_at, id from commands where id = ${refusedCommandId})`,
    )
    .orderBy("threadInputs.queueRank", "asc")
    .execute();
  if (behind.length === 0) return;
  const now = new Date();
  const ids = behind.map(({ messageId }) => messageId);
  await transaction
    .updateTable("commands")
    .set({
      lastError: jsonValue({
        message: "A message sent before this one was not delivered",
      }),
      status: "failed",
      updatedAt: now,
    })
    .where(
      "id",
      "in",
      behind.map(({ commandId }) => commandId),
    )
    .where("status", "=", "pending")
    .execute();
  const returned = await transaction
    .updateTable("threadInputs")
    .set({
      cancelReason: null,
      runId: null,
      state: "pending",
      steerCommandId: null,
      updatedAt: now,
    })
    .where("messageId", "in", ids)
    .where("state", "=", "claimed")
    .returningAll()
    .execute();
  await transaction
    .updateTable("messages")
    .set({
      runId: null,
    })
    .where("id", "in", ids)
    .execute();
  const returnedById = new Map(returned.map((row) => [row.messageId, row]));

  for (const messageId of ids) {
    const row = returnedById.get(messageId);
    if (row)
      await refreshChangedInput(
        transaction,
        {
          environmentId: thread.environmentId,
          id: thread.threadId,
        },
        row,
      );
  }
}
/** Refused where the main computer has no account in the place of the one a message names. */
export function requireAccountInPlace(place: AccountInPlace | null): HarnessInstanceId {
  if (place?.harnessInstanceId) return place.harnessInstanceId;
  if (!place || place.unsettled)
    throw new OpensteerError({
      code: "conflict",
      message: "The main computer isn’t connected yet",
      retryable: true,
    });
  throw new OpensteerError({
    code: "conflict",
    reason: "ai-not-on-main-computer",
    message: "The AI chosen for this message isn’t on the main computer. Choose another one.",
  });
}

async function lockThreadInputPreconditions(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly requestedBy: UserId;
    readonly source: ThreadInputSource;
    readonly threadId: ThreadId;
    readonly policy: EnqueueThreadInputRequest["policy"];
    readonly execution?: EnqueueThreadInputRequest["execution"];
    readonly inItsPlace?: EnqueueThreadInputRequest["inItsPlace"];
    readonly expectedHarnessRevision?: number;
  },
): Promise<{
  readonly executionValid: boolean;
  /** The account the message runs on, where it names one. */
  readonly pickedAccount?: HarnessInstanceId;
  /** Not valid because the task's computer was removed: it can never run again. */
  readonly computerRemoved?: boolean;
  readonly account?: Pick<HarnessInstanceRecord, "driverKind" | "providedBy">;
  readonly prelockedActiveRunId: RunId | null;
  /** The source may bring this Done task back without the person: see `sourceReopensDoneTask`. */
  readonly reopensDone: boolean;
  readonly thread: ThreadRow;
}> {
  await requirePersonalOwner(transaction, input.requestedBy);
  const observed =
    input.expectedHarnessRevision !== undefined
      ? await transaction
          .selectFrom("threads")
          .select("harnessInstanceId")
          .where("id", "=", input.threadId)
          .where("removedAt", "is", null)
          .executeTakeFirstOrThrow(
            () => new OpensteerError({ code: "not_found", message: "Task not found" }),
          )
      : undefined;
  const active = await transaction
    .selectFrom("runs")
    .select("id")
    .where("threadId", "=", input.threadId)
    .where("status", "in", nonTerminalRunStatuses)
    .where((eb) =>
      eb.or([
        input.policy === "steer"
          ? eb("status", "in", steerableRunStatuses)
          : input.policy === "auto"
            ? eb("status", "in", ["running", "waiting", "starting"])
            : eb("status", "=", "running"),
        eb("maintenance", "is not", null),
      ]),
    )
    .orderBy("runOrdinal", "asc")
    .limit(1)
    .executeTakeFirst();
  const sourceRunId =
    input.source.kind === "agent"
      ? input.source.runId
      : input.source.kind === "platform"
        ? input.source.sourceRunId
        : null;
  const runIds = [
    ...new Set([active?.id, sourceRunId].filter((id): id is RunId => Boolean(id))),
  ].sort();
  if (runIds.length)
    await transaction
      .selectFrom("runs")
      .select("id")
      .where("id", "in", runIds)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  if (input.source.kind === "trigger")
    await transaction
      .selectFrom("triggerOccurrences")
      .select("id")
      .where("id", "=", input.source.occurrenceId)
      .forNoKeyUpdate()
      .executeTakeFirst();
  const harnessId =
    input.execution?.harnessInstanceId ??
    (input.expectedHarnessRevision === undefined ? undefined : observed?.harnessInstanceId);
  const inItsPlace = input.execution && input.inItsPlace;
  const lockHarness = (id: HarnessInstanceId) =>
    transaction
      .selectFrom("harnessInstances")
      .select([
        "runtimeRevision",
        "enabled",
        "environmentId",
        "driverKind",
        "providedBy",
        "removedAt",
      ])
      .where("id", "=", id)
      .forShare()
      .executeTakeFirst();
  const harnesses = new Map<string, Awaited<ReturnType<typeof lockHarness>>>();
  for (const id of [...new Set([harnessId, inItsPlace?.harnessInstanceId])]
    .filter((id): id is HarnessInstanceId => Boolean(id))
    .sort())
    harnesses.set(id, await lockHarness(id));
  let harness = harnessId ? harnesses.get(harnessId) : null;
  if (
    input.expectedHarnessRevision !== undefined &&
    harness?.runtimeRevision !== input.expectedHarnessRevision
  )
    throw harnessRevisionChanged();
  const lockedThread = await transaction
    .selectFrom("threads")
    .selectAll("threads")
    .select(
      input.policy === "report"
        ? sql<boolean>`true`.as("executionAdmitted")
        : executionEnvironmentAdmitted(sql.ref("threads.environmentId"), input.requestedBy).as(
            "executionAdmitted",
          ),
    )
    .where("threads.id", "=", input.threadId)
    .where("threads.removedAt", "is", null)
    .forNoKeyUpdate("threads")
    .executeTakeFirstOrThrow(
      () => new OpensteerError({ code: "not_found", message: "Task not found" }),
    );
  const { executionAdmitted, ...thread } = lockedThread;
  let pickedAccount = input.execution?.harnessInstanceId;
  if (
    inItsPlace?.environmentId === thread.environmentId &&
    harness?.environmentId !== thread.environmentId
  ) {
    pickedAccount = requireAccountInPlace(inItsPlace);
    harness = harnesses.get(pickedAccount);
  }
  if (
    input.execution &&
    (!harness?.enabled || harness.removedAt || harness.environmentId !== thread.environmentId)
  )
    throw new OpensteerError({
      code: "conflict",
      message: "AI engine is unavailable on this computer",
    });
  if (input.source.kind === "platform" && input.source.cause === taskQuestionCause) {
    const question = await taskQuestionNoticeSource(
      transaction,
      RequestIdSchema.parse(input.source.referenceId),
    );
    const worker = question
      ? await transaction
          .selectFrom("threads")
          .selectAll()
          .where("id", "=", question.request.originatingThreadId)
          .executeTakeFirst()
      : null;
    if (
      !question ||
      !worker ||
      question.parentThreadId !== thread.id ||
      question.parentRunId !== sourceRunId ||
      !threadAccessModeAtMost(worker.accessMode, thread.accessMode)
    )
      throw new OpensteerError({ code: "conflict", message: "Task question is unavailable" });
  }
  if (input.source.kind === "watch")
    await transaction
      .selectFrom("triggerWatchActivations")
      .select("id")
      .where("id", "=", input.source.activationId)
      .forNoKeyUpdate()
      .executeTakeFirst();
  const reopensDone =
    thread.doneAt !== null &&
    (await sourceReopensDoneTask(
      transaction,
      input.source,
      input.policy === "auto" ? "queue" : input.policy,
      thread.id,
    ));
  if (thread.doneAt && input.policy !== "report" && input.source.kind !== "human" && !reopensDone)
    throw new OpensteerError({ code: "conflict", message: "This task is Done. Reopen it first." });
  const executionValid =
    input.policy === "report" || (thread.status !== "archived" && executionAdmitted === true);
  return {
    reopensDone,
    thread,
    ...(harness ? { account: harness } : {}),
    ...(pickedAccount ? { pickedAccount } : {}),
    prelockedActiveRunId: active?.id ?? null,
    executionValid,
    ...(!executionValid &&
    thread.status !== "archived" &&
    (await computerRemoved(transaction, thread))
      ? { computerRemoved: true }
      : {}),
  };
}

/** Whether the task's computer was removed (its Runner revoked): it can never run again. */
async function computerRemoved(
  transaction: Transaction<DatabaseSchema>,
  thread: Pick<ThreadRow, "environmentId">,
): Promise<boolean> {
  const row = await transaction
    .selectFrom("executionEnvironments")
    .leftJoin("runners", "runners.id", "executionEnvironments.runnerId")
    .select(sql<boolean>`runners.id is null or runners.revoked_at is not null`.as("removed"))
    .where("executionEnvironments.id", "=", thread.environmentId)
    .executeTakeFirst();
  return row?.removed !== false;
}

interface ResolvedThreadInputFacts {
  readonly actorPrincipalId: PrincipalId;
  readonly author: MessageAuthor;
  readonly authoritySource: Readonly<Record<string, unknown>>;
  /** Human ingress acquires a root only after delivery chooses steer vs. a new Run. */
  readonly causalChainId: CausalChainId | null;
  readonly kind: MessageKind;
  readonly replyTarget: ReplyTarget | null;
}

/** The task holds all the undelivered inputs it may. Its next Run makes room, so a sender waits. */
export function isTaskInboxFull(error: unknown): boolean {
  return error instanceof OpensteerError && error.code === "resource_exhausted";
}

export async function assertThreadInputCapacity(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  contentBytes: number,
  policy: "report" | "queue" | "steer" = "queue",
  replacingMessageId?: MessageId,
): Promise<void> {
  const pendingUsage = await transaction
    .selectFrom("threadInputs")
    .innerJoin("messages", "messages.id", "threadInputs.messageId")
    .select(({ fn }) => [
      fn.countAll<string>().as("count"),
      sql<string>`coalesce(sum(octet_length(messages.content::text)), 0)`.as("bytes"),
    ])
    .where("threadInputs.threadId", "=", threadId)
    // Capacity bounds deliverable backlog: `pending` and `claimed` for work
    // inputs (an `unknown` work input is retained delivery history and is never
    // dispatched again), plus `unknown` for passive `report` inputs (which a
    // later Run claims again).
    .where(
      "threadInputs.state",
      "in",
      policy === "report" ? ["pending", "claimed", "unknown"] : ["pending", "claimed"],
    )
    .where("threadInputs.policy", policy === "report" ? "=" : "!=", "report")
    .$if(replacingMessageId !== undefined, (query) =>
      query.where("threadInputs.messageId", "!=", replacingMessageId!),
    )
    .executeTakeFirstOrThrow();
  const maxEntries =
    policy === "report" ? threadReportMaxPendingEntries : threadInputMaxPendingEntries;
  const maxBytes =
    policy === "report"
      ? threadReportMaxPendingSerializedBytes
      : threadInputMaxPendingSerializedBytes;
  if (safeCount(pendingUsage.count) >= maxEntries) {
    throw new OpensteerError({
      code: "resource_exhausted",
      message: `A task can hold at most ${maxEntries} undelivered ${policy === "report" ? "reports" : "work inputs"}`,
    });
  }
  if (safeCount(pendingUsage.bytes) + contentBytes > maxBytes) {
    throw new OpensteerError({
      code: "resource_exhausted",
      message: "The task inbox reached its durable byte limit",
    });
  }
}
function normalizedThreadInputSource(source: ThreadInputSource): ThreadInputSource {
  switch (source.kind) {
    case "human":
      return {
        kind: "human",
      };
    case "connection":
      return {
        kind: "connection",
        connectionId: source.connectionId,
        // Where the reply goes is part of the request; who wrote it is not.
        ...(source.chat
          ? {
              chat: {
                conversationId: source.chat.conversationId,
                revision: source.chat.revision,
                sender: { displayName: "", externalUserId: source.chat.sender.externalUserId },
              },
            }
          : {}),
      };
    case "agent":
      return {
        kind: "agent",
        runId: source.runId,
      };
    case "trigger":
      return {
        kind: "trigger",
        occurrenceId: source.occurrenceId,
      };
    case "watch":
      return {
        kind: "watch",
        activationId: source.activationId,
        observationId: source.observationId,
        revisionId: source.revisionId,
        triggerId: source.triggerId,
      };
    case "platform":
      return {
        kind: "platform",
        cause: source.cause,
        ...(source.referenceId
          ? {
              referenceId: source.referenceId,
            }
          : {}),
        ...(source.sourceRunId ? { sourceRunId: source.sourceRunId } : {}),
      };
    case "automation":
      return {
        kind: "automation",
        noticeId: source.noticeId,
        triggerId: source.triggerId,
      };
  }
}
export function deliverTaskQuestionNotice(
  database: Kysely<DatabaseSchema>,
  requestId: RequestId,
  isWaiting: (parentThreadId: ThreadId, workerThreadId: ThreadId) => boolean,
): Promise<void> {
  return commitPersonalMutation(database, async (transaction) => {
    const source = await taskQuestionNoticeSource(transaction, requestId);
    if (!source) return;
    const key = `task-question:${requestId}`;
    await lockCommandIdempotency(transaction, source.request.requestedBy, key);
    if (
      await transaction
        .selectFrom("taskQuestionNotices")
        .select("requestId")
        .where("requestId", "=", requestId)
        .executeTakeFirst()
    )
      return;
    const input: EnqueueThreadInputRequest = {
      idempotencyKey: key,
      policy: "auto",
      requestedBy: source.request.requestedBy,
      threadId: source.parentThreadId,
      source: {
        kind: "platform",
        cause: taskQuestionCause,
        referenceId: requestId,
        sourceRunId: source.parentRunId,
      },
      content: [
        {
          type: "text",
          text: `Task ${JSON.stringify(source.workerTitle)} (${source.workerThreadId}) asked ${JSON.stringify(requestTitleText(source.request.presentation))}. Read it with opensteer_request_read, requestId ${requestId}. Answer with opensteer_request_answer when the answer follows from the task or the person's instructions, or leave it for the person.`,
        },
      ],
    };
    const prepared = await lockThreadInputPreconditions(transaction, input);
    if (isWaiting(source.parentThreadId, source.workerThreadId)) {
      await transaction
        .insertInto("taskQuestionNotices")
        .values({
          requestId,
          messageId: null,
        })
        .execute();
      return;
    }
    const queued = await enqueueThreadInputInTransaction(transaction, input, prepared);
    await transaction
      .insertInto("taskQuestionNotices")
      .values({
        requestId,
        messageId: queued.message.id,
      })
      .execute();
  });
}
export function cancelSettledTaskQuestionNotice(
  database: Kysely<DatabaseSchema>,
  requestId: RequestId,
): Promise<void> {
  return commitPersonalMutation(database, async (transaction) => {
    const notice = await transaction
      .selectFrom("taskQuestionNotices")
      .innerJoin("threadInputs", "threadInputs.messageId", "taskQuestionNotices.messageId")
      .innerJoin("threads", "threads.id", "threadInputs.threadId")
      .select(["taskQuestionNotices.messageId", "threads.id", "threads.environmentId"])
      .where("taskQuestionNotices.requestId", "=", requestId)
      .where("threadInputs.state", "=", "pending")
      .executeTakeFirst();
    if (!notice?.messageId) return;
    const reserved = await transaction
      .selectFrom("runs")
      .select(["id", "status"])
      .where("seedInputId", "=", notice.messageId)
      .where("status", "in", nonTerminalRunStatuses)
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute();
    if (reserved.some(({ status }) => status !== "queued")) return;
    await lockThreadRow(transaction, notice.id);
    await lockRunProjectionRows(transaction, {
      threadIds: [notice.id],
      runIds: reserved.map(({ id }) => id),
    });
    if (await taskQuestionNoticeIsPending(transaction, notice.messageId)) return;
    const cancelled = await transaction
      .updateTable("threadInputs")
      .set({
        state: "cancelled",
        cancelReason: "withdrawn",
        updatedAt: new Date(),
      })
      .where("messageId", "=", notice.messageId)
      .where("state", "=", "pending")
      .returningAll()
      .executeTakeFirst();
    if (!cancelled) return;
    await refreshChangedInput(transaction, notice, cancelled);
    for (const run of reserved)
      await finalizeRunTransaction(transaction, {
        runId: run.id,
        status: "interrupted",
        source: "host",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(),
      });
  });
}
function deliveryControlKey(key: string) {
  return `delivery:${createHash("sha256").update(key).digest("hex")}`;
}
// A task's creation command and its first message legitimately share a key.
// Save the receipt for a merged schedule in its own command namespace.
function mergedWakeKey(key: string) {
  return `merged-wake:${createHash("sha256").update(key).digest("hex")}`;
}
const mergedWakeReceipt = z.object({
  kind: z.literal("merged-wake"),
  messageId: MessageIdSchema,
  requestFingerprint: z.string(),
});
export async function lockThreadInputIdempotency(
  transaction: Transaction<DatabaseSchema>,
  request: Pick<
    EnqueueThreadInputRequest,
    "requestedBy" | "idempotencyKey" | "compaction" | "source" | "policy"
  >,
): Promise<void> {
  const idempotencyKeys = [request.idempotencyKey];
  if (request.policy === "auto" && request.source.kind !== "platform")
    idempotencyKeys.push(deliveryControlKey(request.idempotencyKey));
  if (request.compaction === "compactFirst" && request.source.kind === "human")
    idempotencyKeys.push(
      `compact-send:${createHash("sha256").update(request.idempotencyKey).digest("hex")}`,
    );
  for (const key of idempotencyKeys.sort())
    await lockCommandIdempotency(transaction, request.requestedBy, key);
}

export async function validateAttachmentRoute(
  transaction: Transaction<DatabaseSchema>,
  selected: Pick<ThreadRow, "environmentId" | "harnessInstanceId" | "modelSelection">,
  steering: boolean,
  check: EnqueueThreadInputRequest["validateNewAttachmentInput"],
) {
  const harness = await transaction
    .selectFrom("harnessInstances")
    .select("driverKind")
    .where("id", "=", selected.harnessInstanceId)
    .executeTakeFirst();
  if (!harness)
    throw new OpensteerError({
      code: "conflict",
      message: "Selected AI engine is no longer available",
    });
  check?.({
    driverKind: harness.driverKind,
    environmentId: selected.environmentId,
    harnessInstanceId: selected.harnessInstanceId,
    modelSelection: selected.modelSelection,
    recordedCatalog: await getHarnessCatalog(
      transaction,
      selected.environmentId,
      selected.harnessInstanceId,
    ),
    steering,
  });
}

/**
 * Whether this comes from work a Stop from a linked chat ended, with nobody asking for it now: news
 * of what a Run left running, or a question of its closed without the person's answer.
 */
async function endedByChatStop(
  transaction: Transaction<DatabaseSchema>,
  { source, threadId }: Pick<EnqueueThreadInputRequest, "source" | "threadId">,
): Promise<boolean> {
  if (
    source.kind !== "platform" ||
    !source.sourceRunId ||
    (source.cause !== backgroundWakeCause && source.cause !== requestResolvedCause)
  )
    return false;
  const run = await transaction
    .selectFrom("runs")
    .select("createdAt")
    .where("id", "=", source.sourceRunId)
    .executeTakeFirst();
  if (!run || !(await stoppedFromChat(transaction, threadId, run.createdAt))) return false;
  if (source.cause === backgroundWakeCause) return true;
  const closed = await transaction
    .selectFrom("requests")
    .select("id")
    .where("id", "=", source.referenceId as RequestId)
    .where("status", "not in", ["fulfilled", "declined"])
    .executeTakeFirst();
  return closed !== undefined;
}

export async function enqueueThreadInputInTransaction(
  transaction: Transaction<DatabaseSchema>,
  request: EnqueueThreadInputRequest,
  prepared?: Awaited<ReturnType<typeof lockThreadInputPreconditions>>,
): Promise<EnqueuedThreadInput> {
  let content = ContentPartSchema.array().min(1).parse(request.content);
  if (
    (request.source.kind === "agent" || request.source.kind === "connection") &&
    !request.forwardedPlaces &&
    content.some(isPlaceContentPart)
  ) {
    throw new OpensteerError({
      code: "bad_request",
      message: "An agent can forward place references only through delegation.",
    });
  }
  let automatic = request.policy === "auto";
  let policy = ThreadInputPolicySchema.parse(automatic ? "queue" : request.policy);
  if (request.freshContext && policy !== "queue")
    throw new OpensteerError({
      code: "bad_request",
      message: "freshContext requires queue delivery.",
    });
  requireBoundedIdentity(request.idempotencyKey, "Thread input idempotency key", 255);
  const { nativeModelId: _nativeId, ...requestedModel } = request.execution?.modelSelection ?? {};
  const requestFingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        content,
        ...(request.compaction ? { compaction: request.compaction } : {}),
        ...(request.execution
          ? { execution: { ...request.execution, modelSelection: requestedModel } }
          : {}),
        policy: request.policy,
        ...(request.freshContext ? { freshContext: true } : {}),
        source: normalizedThreadInputSource(request.source),
        threadId: request.threadId,
        ...(request.requireUnassigned
          ? {
              requireUnassigned: true,
            }
          : {}),
        ...(request.quotedMessageId
          ? {
              quotedMessageId: request.quotedMessageId,
            }
          : {}),
      }),
      "utf8",
    )
    .digest("base64url");
  await lockThreadInputIdempotency(transaction, request);
  const existing = await transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("requestedBy", "=", request.requestedBy)
    .where("idempotencyKey", "=", request.idempotencyKey)
    .executeTakeFirst();
  if (existing) {
    if (existing.requestFingerprint !== requestFingerprint) {
      throw idempotencyConflict(request.idempotencyKey);
    }
    return replayThreadInput(transaction, existing);
  }
  // The original message may already have gone out, or the queue may
  // have gone on hold since the schedule merged into it.
  if (request.source.kind === "trigger") {
    const receipt = await findCommandByIdempotency(
      transaction,
      request.requestedBy,
      mergedWakeKey(request.idempotencyKey),
    );
    const saved =
      receipt?.type === "thread.sendMessage" && receipt.status === "succeeded"
        ? mergedWakeReceipt.safeParse(receipt.payload)
        : undefined;
    if (saved?.success) {
      if (saved.data.requestFingerprint !== requestFingerprint)
        throw idempotencyConflict(request.idempotencyKey);
      const reused = await transaction
        .selectFrom("threadInputs")
        .selectAll()
        .where("messageId", "=", saved.data.messageId)
        .where("threadId", "=", request.threadId)
        .where("requestedBy", "=", request.requestedBy)
        .executeTakeFirstOrThrow();
      return replayThreadInput(transaction, reused);
    }
  }
  // Preferences precede Runs and Threads in lock order. A replay never writes them again.
  if (request.execution && request.source.kind === "human")
    await transaction
      .selectFrom("personalSettings")
      .select("ownerId")
      .where("ownerId", "=", request.requestedBy)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
  // Take the origin after preferences and before Runs. The message either sees
  // Resume or commits in time for Resume to find it.
  if (request.source.kind === "human" && !request.startsTask)
    await transaction
      .selectFrom("agentConnections")
      .innerJoin("threads", "threads.originConnectionId", "agentConnections.id")
      .select("agentConnections.id")
      .where("threads.id", "=", request.threadId)
      .forShare("agentConnections")
      .executeTakeFirst();
  const preconditions = prepared ?? (await lockThreadInputPreconditions(transaction, request));
  const { executionValid, pickedAccount, prelockedActiveRunId } = preconditions;
  let thread = preconditions.thread;
  if (await endedByChatStop(transaction, request)) {
    // The task reads it with its next message.
    automatic = false;
    policy = "report";
  }
  let execution =
    request.execution && pickedAccount
      ? { ...request.execution, harnessInstanceId: pickedAccount }
      : request.execution;
  const ahead =
    automatic || execution
      ? await nextExecution(
          transaction,
          thread,
          (
            await transaction
              .selectFrom("threads")
              .select(queuedExecutions(transaction).as("queued"))
              .where("id", "=", thread.id)
              .executeTakeFirstOrThrow()
          ).queued,
        )
      : null;
  if (execution && executionValid) {
    // An agent hears it now. Whose the chat is counts as the message starts (`inputPick`).
    if (request.source.kind !== "human")
      await assertAccountOwnerStays(transaction, thread, execution.harnessInstanceId);
    const mode = execution.accessMode ?? ahead?.accessMode ?? thread.accessMode;
    if (
      request.authority &&
      execution.accessMode &&
      !(
        request.authority.kind === "connection" &&
        request.authority.admit &&
        request.authority.approved?.idempotencyKey === request.idempotencyKey &&
        request.authority.approved.accessMode === mode &&
        (request.startsTask || request.authority.approved.threadId === request.threadId)
      ) &&
      !threadAccessModeAtMost(mode, request.authority.accessMode)
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "New work must not exceed the caller’s approved access mode",
      });
    const catalog = await getHarnessCatalog(
      transaction,
      thread.environmentId,
      execution.harnessInstanceId,
    );
    const validated = request.validateExecution?.(
      thread.environmentId,
      preconditions.account!,
      mode,
      catalog,
      pickedAccount !== request.execution?.harnessInstanceId,
    );
    const modelSelection = validated?.modelSelection ?? execution.modelSelection;
    execution = { ...execution, modelSelection };
    if (request.source.kind === "human")
      await rememberExecutionChoice(transaction, request.requestedBy, {
        ...(request.notPicked
          ? {}
          : {
              selection: {
                environmentId: thread.environmentId,
                harnessInstanceId: execution.harnessInstanceId,
                modelSelection,
              },
              picked: !request.startsTask,
            }),
        accessMode: mode,
        offeredModes: validated?.accessModes,
      });
  }
  const selectedChoice = inputChoice(inputChoice(thread, ahead), execution);
  if (
    request.maintenance &&
    !(await compactionIsEligible(
      transaction,
      thread.id,
      request.maintenance,
      request.maintenanceNowMs ?? Date.now(),
    ))
  )
    throw new OpensteerError({ code: "conflict", message: "Compaction is no longer eligible" });
  const messageId = createId("message");

  if (
    request.compaction === "compactFirst" &&
    request.source.kind === "human" &&
    policy === "queue" &&
    !request.freshContext
  ) {
    const session = await transaction
      .selectFrom("providerSessions")
      .selectAll()
      .where("threadId", "=", thread.id)
      .where("active", "=", true)
      .executeTakeFirst();
    if (session?.contextSnapshot) {
      const maintenance = {
        kind: "claude-compaction",
        reason: "before-send",
        providerSessionId: session.id,
        sourceRunId: session.contextSnapshot.sourceRunId,
        pairedInputId: messageId,
      } as const;
      if (await compactionIsEligible(transaction, thread.id, maintenance, Date.now())) {
        await enqueueThreadInputInTransaction(
          transaction,
          {
            threadId: thread.id,
            requestedBy: request.requestedBy,
            maintenance,
            idempotencyKey: `compact-send:${createHash("sha256").update(request.idempotencyKey).digest("hex")}`,
            policy: "queue",
            content: [{ type: "text", text: "/compact" }],
            source: {
              kind: "platform",
              cause: "claude-compaction",
              sourceRunId: maintenance.sourceRunId,
            },
          },
          preconditions,
        );
        thread = {
          ...thread,
          nextMessageSequence: String(BigInt(thread.nextMessageSequence) + 1n),
        };
      }
    }
  }
  const facts = await resolveThreadInputFacts(transaction, {
    messageId,
    policy,
    requestedBy: request.requestedBy,
    source: request.source,
    targetThread: thread,
  });
  const inputConnectionId = await threadInputLineageId(transaction, request.source);
  await assertInputLineage(transaction, request.requestedBy, thread, {
    connectionId: inputConnectionId,
    acting: request.source.kind === "connection",
  });
  // The connection a Run started from this input works for: the task's own, else the input's.
  const executionConnectionId = thread.originConnectionId ?? inputConnectionId;
  // A new request for work can outlive the limit. Leave earlier messages
  // held until then, even across restarts. Replays already returned above.
  const wakeAfterLimit =
    thread.inputQueuePaused &&
    thread.inputQueuePausedBy === null &&
    !prelockedActiveRunId &&
    thread.status === "failed" &&
    thread.failureCode === harnessUsageLimitFailureCode &&
    !thread.doneAt &&
    !thread.unconfirmedStopRunId &&
    thread.pendingRequestCount === 0 &&
    thread.limitRecovery === null &&
    (!thread.usageLimitResetAt || thread.usageLimitResetAt <= executionDate(transaction)) &&
    policy === "queue" &&
    executionValid &&
    (request.source.kind === "agent" ||
      request.source.kind === "connection" ||
      request.source.kind === "trigger" ||
      request.source.kind === "watch");
  const waiting =
    request.source.kind === "trigger" && policy === "queue"
      ? await sameScheduledWake(transaction, {
          content,
          occurrenceId: request.source.occurrenceId,
          threadId: thread.id,
        })
      : undefined;
  if (waiting) {
    // A retry of this tick must never lift a later hold.
    await transaction
      .insertInto("commands")
      .values({
        id: createId("command"),
        type: "thread.sendMessage",
        requestedBy: request.requestedBy,
        idempotencyKey: mergedWakeKey(request.idempotencyKey),
        environmentId: thread.environmentId,
        threadId: thread.id,
        runId: null,
        actorPrincipalId: facts.actorPrincipalId,
        authoritySource: jsonValue(facts.authoritySource),
        status: "succeeded",
        dispatcherId: null,
        lastError: null,
        payload: jsonValue({
          kind: "merged-wake",
          messageId: waiting.messageId,
          requestFingerprint,
        }),
      })
      .execute();
    if (!wakeAfterLimit) return replayThreadInput(transaction, waiting);
  }

  if (request.source.kind === "human" && policy !== "report" && prelockedActiveRunId) {
    const prior = await transaction
      .selectFrom("runs")
      .select(["id", "status", "maintenance", "bindingGeneration"])
      .where("id", "=", prelockedActiveRunId)
      .executeTakeFirst();
    if (
      prior?.maintenance?.reason === "idle" &&
      (prior.status === "queued" ||
        (prior.status === "starting" && prior.bindingGeneration === null))
    )
      await finalizeRunTransaction(transaction, {
        runId: prior.id,
        status: "interrupted",
        source: "host",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(),
      });
  }

  if (thread.doneAt && request.policy !== "report") {
    // Writing to a Done task reopens it for whoever could reopen it by hand.
    const reopens =
      preconditions.reopensDone ||
      (request.source.kind === "human" &&
        (await requireThreadWriteAuthority(
          transaction,
          thread,
          {
            requestedBy: request.requestedBy,
          },
          "reopen",
        ).then(
          () => true,
          (error: unknown) => {
            if (error instanceof OpensteerError && error.code === "forbidden") return false;
            throw error;
          },
        )));
    if (!reopens)
      throw new OpensteerError({
        code: "conflict",
        message: "This task is Done. Reopen it first.",
      });
    await transaction
      .updateTable("threads")
      .set({
        doneAt: null,
        doneReason: null,
        doneBy: null,
        // A reopened task comes back at the top of its person's list.
        orderKey: taskOrderKeyAt(new Date()),
      })
      .where("id", "=", thread.id)
      .execute();
    thread = {
      ...thread,
      doneAt: null,
      doneReason: null,
      doneBy: null,
    };
    await publishThreadSummary(transaction, thread.id);
  }
  // Only a direct message from the starter can lift its own hold. A separate
  // Stop of the task still needs the person or an explicit task resume.
  const starterWrites =
    thread.inputQueuePaused &&
    request.source.kind === "connection" &&
    inputConnectionId === thread.originConnectionId &&
    (
      await transaction
        .selectFrom("commands")
        .select("authoritySource")
        .where("threadId", "=", thread.id)
        .where("type", "in", ["thread.stop", "run.interrupt"])
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst()
    )?.authoritySource.stoppedWithAgent === true;
  if (
    wakeAfterLimit ||
    (thread.inputQueuePaused &&
      (request.source.kind === "human" || starterWrites) &&
      policy !== "report" &&
      executionValid)
  ) {
    await transaction
      .updateTable("threads")
      .set({ inputQueuePaused: false, inputQueuePausedBy: null })
      .where("id", "=", thread.id)
      .execute();
    thread = { ...thread, inputQueuePaused: false, inputQueuePausedBy: null };
    await publishRunQueue(transaction, thread.id);
    if (waiting) {
      await refreshInputQueue(transaction, thread.id);
      await ensureQueuedRun(transaction, thread);
      return { ...(await replayThreadInput(transaction, waiting)), inputQueuePaused: false };
    }
  }
  // A message waits rather than act in a reply that may do more than its sender.
  const mayAct = (run: Pick<RunRow, "accessMode">) =>
    !request.authority || threadAccessModeAtMost(run.accessMode, request.authority.accessMode);
  let declined = false;
  let switching = false;
  let interruptedGrants: readonly RevokedRunGrant[] = [];
  const controls: RunnerControlInput[] = [];
  if (automatic && executionValid && prelockedActiveRunId && !thread.inputQueuePaused) {
    const live = await transaction
      .selectFrom("runs")
      .selectAll()
      .where("id", "=", prelockedActiveRunId)
      .executeTakeFirst();
    if (
      live &&
      !live.maintenance &&
      !live.finishIntent &&
      live.requestedBy === request.requestedBy &&
      live.connectionId === executionConnectionId &&
      mayAct(live) &&
      !(await runWasStopped(transaction, live.id))
    ) {
      const control = {
        idempotencyKey: deliveryControlKey(request.idempotencyKey),
        requestedBy: request.requestedBy,
        runId: live.id,
        threadId: thread.id,
      };
      if (
        !waitsForBackground(live, selectedChoice) &&
        changesEngine(live, selectedChoice) &&
        (request.source.kind === "human" || execution) &&
        (live.status === "running" || live.status === "waiting")
      ) {
        controls.push({
          ...control,
          type: "run.interrupt",
          keepQueueRunning: true,
          ...(request.authority ? { authority: request.authority } : {}),
        });
        switching = true;
      } else if (
        live.status === "waiting" &&
        request.source.kind === "human" &&
        request.sealDecline
      ) {
        const approvals = await transaction
          .selectFrom("requests")
          .select(["id", "revision", "presentation"])
          .where("originatingRunId", "=", live.id)
          .where("kind", "=", "harness.approval")
          .where("mode", "=", "live")
          .where("status", "=", "pending")
          .where("responseCommandId", "is", null)
          .orderBy("id")
          .execute();
        for (const approval of approvals) {
          const option =
            approval.presentation.kind === "choice"
              ? approval.presentation.options.find(requestOptionDeclines)
              : null;
          if (!option) continue;
          const response = { kind: "choice" as const, optionId: option.id };
          const binding = { requestId: approval.id, runId: live.id, threadId: thread.id };
          controls.push({
            ...control,
            idempotencyKey: `decline:${messageId}:${approval.id}`,
            type: "request.respond",
            requestId: approval.id,
            expectedRevision: approval.revision,
            response,
            sealedResponse: await request.sealDecline(response, binding),
          });
          declined = true;
        }
      }
    }
  }
  // The unlocked read widens the projection lock to the result Run's rows; the locked read decides.
  const observedAssignment = await liveThreadAssignment(transaction, thread.id);
  await lockThreadProjectionParents(transaction, {
    threadIds: [thread.id],
    runIds: prelockedActiveRunId ? [prelockedActiveRunId] : [],
    attachmentIds: content.flatMap((part) => (part.type === "artifact" ? [part.artifactId] : [])),
    assignmentIds: observedAssignment ? [observedAssignment.id] : [],
  });
  const activeAssignment =
    !observedAssignment && activePersonalMutation(transaction)
      ? undefined
      : await liveThreadAssignment(transaction, thread.id, true);
  if (request.requireUnassigned && activeAssignment?.status === "open")
    throw new OpensteerError({
      code: "conflict",
      message: "Task already has an open delegation",
    });
  // News of work left running belongs to the task, whatever became of the delegation it served.
  const sourceRunId =
    request.source.kind === "agent"
      ? request.source.runId
      : request.source.kind === "platform" &&
          request.source.cause !== backgroundWakeCause &&
          request.source.cause !== backgroundEndedCause
        ? request.source.sourceRunId
        : null;
  const sourceRun = sourceRunId
    ? await transaction
        .selectFrom("runs")
        .select(["id", "assignmentId", "status", "threadId"])
        .where("id", "=", sourceRunId)
        .executeTakeFirst()
    : null;
  if (request.source.kind === "agent" && sourceRun && policy !== "report")
    await assertLineageCompatibleReuse(transaction, sourceRun.threadId, thread.id);
  if (
    policy !== "report" &&
    (request.source.kind === "trigger" || request.source.kind === "watch")
  ) {
    const anchor =
      request.source.kind === "trigger"
        ? await transaction
            .selectFrom("triggerOccurrences")
            .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
            .select("triggers.anchorThreadId")
            .where("triggerOccurrences.id", "=", request.source.occurrenceId)
            .executeTakeFirst()
        : await transaction
            .selectFrom("triggerWatchActivations")
            .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
            .select("triggers.anchorThreadId")
            .where("triggerWatchActivations.id", "=", request.source.activationId)
            .executeTakeFirst();
    if (anchor && anchor.anchorThreadId !== thread.id)
      await assertLineageCompatibleReuse(transaction, anchor.anchorThreadId, thread.id);
  }
  if (sourceRun?.assignmentId) {
    const sourceAssignment = await transaction
      .selectFrom("delegations")
      .select(["id as assignmentId", "status as assignmentStatus", "resultRunId"])
      .where("id", "=", sourceRun.assignmentId)
      .executeTakeFirstOrThrow();
    if (
      !(await assignmentAcceptsRunWork(transaction, {
        ...sourceAssignment,
        runId: sourceRun.id,
        runStatus: sourceRun.status,
      }))
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "Source delegation is finished",
      });
    }
  }
  if (
    sourceRun?.assignmentId &&
    sourceRun.threadId === thread.id &&
    activeAssignment?.id !== sourceRun.assignmentId
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "Continuation belongs to an older delegation",
    });
  }
  // Bind input to the work the Thread is serving, including a result Run still taking turns.
  const assignmentId: AssignmentId | null = activeAssignment?.id ?? null;
  if (request.quotedMessageId && request.source.kind !== "human")
    throw new OpensteerError({
      code: "bad_request",
      message: "Only a person's message can select a conversation quote",
    });
  const quote = request.quotedMessageId
    ? await resolveMessageQuote(transaction, request.quotedMessageId, request.requestedBy)
    : null;
  if (executionValid) {
    await assertThreadInputCapacity(
      transaction,
      thread.id,
      Buffer.byteLength(JSON.stringify(content), "utf8"),
      policy,
    );
  }
  const activeRun = switching
    ? undefined
    : policy === "steer" || automatic
      ? await transaction
          .selectFrom("runs")
          .selectAll()
          .where("threadId", "=", thread.id)
          .where("status", "in", nonTerminalRunStatuses)
          .orderBy("runOrdinal", "asc")
          .limit(1)
          .executeTakeFirst()
      : prelockedActiveRunId === null
        ? undefined
        : await // `waiting` is an unresolved tool/action boundary. The Runner may only be
          // steered between tool calls, after it reports `running`.
          transaction
            .selectFrom("runs")
            .selectAll()
            .where("threadId", "=", thread.id)
            .where("status", "=", "running")
            .executeTakeFirst();
  // The person writing in their conversation contributes to the reply under
  // way: the message is accepted like any other, then handed over by the one
  // operation every moment of readiness shares.
  const conversational =
    activeRun !== undefined &&
    !activeRun.maintenance &&
    !request.freshContext &&
    (await conversationalReply(transaction, thread, facts.replyTarget)) &&
    policy === "queue" &&
    (request.source.kind === "human" ||
      // A chat message that is a conversation with the person (their own direct messages to a
      // bridge only they may speak to: conversationalReply checks which).
      (request.source.kind === "connection" && request.source.chat !== undefined) ||
      Boolean(activeRun.voiceSessionId));
  // A Run whose turn ended while its background work runs on takes the next
  // message from its own requester as a new turn; anything else waits behind it.
  // The person's own message is a turn on the task's choice, so it joins only a
  // Run on that choice; what the Run waits on (answers, results) is its own.
  const joinsBackground =
    !activeRun?.maintenance &&
    !request.freshContext &&
    !(request.source.kind === "connection" && request.source.chat) &&
    !conversational &&
    policy === "queue" &&
    activeRun?.phase === "background" &&
    (!isPersonsMessage({ authoritySource: facts.authoritySource, policy }) ||
      (runFollowsTaskChoice(transaction, activeRun, thread) &&
        runFollowsTaskChoice(transaction, activeRun, selectedChoice))) &&
    !(await inputLeaseBarrier(transaction, thread.id, thread.nextMessageSequence));
  const joinsReply =
    automatic &&
    activeRun &&
    !waitsForBackground(activeRun, selectedChoice) &&
    !conversational &&
    !request.freshContext &&
    (activeRun.status === "running" || activeRun.status === "starting" || declined) &&
    ((!execution && request.source.kind === "platform") ||
      (!changesEngine(activeRun, selectedChoice) &&
        activeRun.accessMode === modeWithinCeiling(transaction, selectedChoice.accessMode))) &&
    !(await inputLeaseBarrier(transaction, thread.id, thread.nextMessageSequence));
  const steerTarget =
    (policy === "steer" || ((joinsBackground || joinsReply) && mayAct(activeRun!))) &&
    !thread.inputQueuePaused &&
    executionValid &&
    activeRun !== undefined &&
    activeRun.assignmentId === assignmentId &&
    activeRun.id === prelockedActiveRunId &&
    activeRun.requestedBy === request.requestedBy &&
    // Never steered into an execution that works under different authority.
    activeRun.connectionId === executionConnectionId &&
    (policy === "steer"
      ? activeRun.environmentId === thread.environmentId &&
        // An agent's steer is part of the turn it steers; the person's is a turn of their own.
        ((request.source.kind !== "human" && !execution) ||
          (runFollowsTaskChoice(transaction, activeRun, thread) &&
            runFollowsTaskChoice(transaction, activeRun, selectedChoice))) &&
        compatibleSteeringTarget(activeRun.replyTarget, facts)
      : isDeepStrictEqual(activeRun.replyTarget, facts.replyTarget))
      ? await resolveSteerTarget(
          transaction,
          declined ? { ...activeRun, status: "running" } : activeRun,
        )
      : null;
  const route = steerTarget?.route ?? null;
  const steerRun =
    steerTarget !== null &&
    activeRun &&
    (policy === "steer" ||
      (route === "native" && steerContentFailure(steerTarget, content) === null))
      ? activeRun
      : null;
  const steer = steerRun !== null;
  if (policy === "steer" && !steer) {
    throw new OpensteerError({
      code: "conflict",
      message: "Steer requires a compatible running turn. Use Queue to start a new turn.",
    });
  }
  if (
    content.some(
      (part) => part.type === "artifact" || part.type === "computer-app" || part.type === "phone",
    )
  ) {
    await validateAttachmentRoute(
      transaction,
      steerRun ?? selectedChoice,
      steer && route === "native",
      request.validateNewAttachmentInput,
    );
  }
  let causalChainId = facts.causalChainId;
  if (!causalChainId) {
    if (steerRun) {
      causalChainId = steerRun.causalChainId;
    } else {
      causalChainId = createId("causalChain");
      await transaction
        .insertInto("causalChains")
        .values({
          id: causalChainId,
          rootMessageId: messageId,
          rootOccurrenceId: null,
        })
        .executeTakeFirstOrThrow();
    }
  }
  const steerCommandId = steer ? createId("command") : null;
  const messageRow = await transaction
    .insertInto("messages")
    .values({
      quote: quote ? jsonValue(quote) : null,
      actorPrincipalId: facts.actorPrincipalId,
      author: jsonValue(facts.author),
      content: jsonValue(content),
      id: messageId,
      kind: facts.kind,
      origin:
        request.source.kind === "human" && request.source.origin
          ? jsonValue(request.source.origin)
          : null,
      runId: steerRun?.id ?? null,
      sequence: thread.nextMessageSequence,
      threadId: thread.id,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await claimMessageAttachments(transaction, {
    content,
    messageId,
    requestedBy: request.requestedBy,
    source: request.source,
    threadId: thread.id,
  });
  for (const control of controls) {
    if (control.type === "request.respond")
      await declineForMessage(transaction, threadPathLinks, control);
    else {
      const applied = await enqueueRunnerControlInTransaction(
        transaction,
        threadPathLinks,
        control,
      );
      interruptedGrants = applied.revokedGrants;
    }
  }
  if (controls.length) await wakeExecutionCommands(transaction);
  let steerCommand: CommandRow | null = null;
  const steerSpec =
    steerRun && steerTarget ? steerCommandSpec(steerTarget, steerRun, messageId) : null;
  if (steerRun && steerCommandId && steerSpec) {
    steerCommand = await transaction
      .insertInto("commands")
      .values({
        actorPrincipalId: facts.actorPrincipalId,
        authoritySource: jsonValue(facts.authoritySource),
        dispatcherId: null,
        environmentId: steerRun.environmentId,
        id: steerCommandId,
        idempotencyKey: `steer:${messageId}`,
        lastError: null,
        payload: jsonValue(steerSpec.payload),
        requestedBy: request.requestedBy,
        runId: steerRun.id,
        status: steerSpec.status,
        threadId: thread.id,
        type: steerSpec.type,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (steerSpec.wake) await wakeExecutionCommands(transaction);
  }
  const inputRow = await transaction
    .insertInto("threadInputs")
    .values({
      // Its effective lineage, so reports and follow-ups batch with the work they belong to.
      ...(executionConnectionId ? { connectionId: executionConnectionId } : {}),
      assignmentId,
      actorPrincipalId: facts.actorPrincipalId,
      authoritySource: jsonValue(facts.authoritySource),
      cancelReason: executionValid
        ? null
        : preconditions.computerRemoved
          ? computerRemovedCancelReason
          : "execution-authority-unavailable",
      causalChainId,
      deliveredAt: null,
      idempotencyKey: request.idempotencyKey,
      messageId,
      policy,
      queueRank: thread.nextMessageSequence,
      replyTarget: facts.replyTarget ? jsonValue(facts.replyTarget) : null,
      requestedBy: request.requestedBy,
      requestFingerprint,
      ...(execution ? { execution: jsonValue(execution) } : {}),
      ...(request.freshContext ? { freshContext: true } : {}),
      runId: steerRun?.id ?? null,
      state: executionValid ? (steer ? "claimed" : "pending") : "cancelled",
      steerCommandId,
      threadId: thread.id,
      updatedAt: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const admittedAt = new Date();
  await transaction
    .updateTable("threads")
    .set({
      nextMessageSequence: sql`next_message_sequence + 1`,
      ...(request.maintenance ? {} : { updatedAt: admittedAt }),
      ...(facts.author.kind === "human" && policy !== "report" && executionValid
        ? {
            askedAt: admittedAt,
          }
        : {}),
    })
    .where("id", "=", thread.id)
    .executeTakeFirstOrThrow();
  const message = messageFromRow(messageRow);
  const durableInput = threadInputFromRow(inputRow);
  const directToEnsureQueuedRun =
    executionValid &&
    policy === "queue" &&
    !(steerCommand && steerRun && steerSpec) &&
    !(conversational && activeRun !== undefined && activeRun.id === prelockedActiveRunId);
  await refreshInputQueue(
    transaction,
    thread.id,
    message.id,
    directToEnsureQueuedRun ? { deferProjection: true } : undefined,
  );
  if (facts.author.kind === "human" && policy !== "report" && executionValid)
    await publishThreadSummary(transaction, thread.id);
  // The pages a person included are the conversation's from the moment the
  // message is, and last, after everything else that kept it.
  const credited = async (result: EnqueuedThreadInput): Promise<EnqueuedThreadInput> => {
    if (request.source.kind !== "human" && !request.forwardedPlaces) return result;
    const browserUsage = await recordIncludedBrowserPages(transaction, {
      content,
      ownerId: request.requestedBy,
      threadId: thread.id,
    });
    return browserUsage.length > 0
      ? {
          ...result,
          browserUsage,
        }
      : result;
  };
  if (steerCommand && steerRun && steerSpec) {
    await recordPersonWaited(transaction, steerRun.id);
    const revokedGrants = steerSpec.supersede
      ? await supersedeForRestart(transaction, steerRun.id)
      : [];
    return credited({
      command: steerCommand,
      disposition: "steering",
      input: durableInput,
      message,
      revokedGrants,
      run: runFromRow(steerRun),
      wasDuplicate: false,
    });
  }
  let handed: Awaited<ReturnType<typeof deliverConversationInputsInTransaction>> = {
    revokedGrants: interruptedGrants,
  };
  if (
    conversational &&
    executionValid &&
    activeRun !== undefined &&
    activeRun.id === prelockedActiveRunId
  ) {
    handed = await deliverConversationInputsInTransaction(transaction, activeRun.id);
    const joined = await transaction
      .selectFrom("threadInputs")
      .selectAll()
      .where("messageId", "=", messageId)
      .executeTakeFirstOrThrow();
    if (joined.state === "claimed" && joined.steerCommandId) {
      return credited({
        command: await transaction
          .selectFrom("commands")
          .selectAll()
          .where("id", "=", joined.steerCommandId)
          .executeTakeFirstOrThrow(),
        disposition: "steering",
        input: threadInputFromRow(joined),
        message: messageFromRow(
          await transaction
            .selectFrom("messages")
            .selectAll()
            .where("id", "=", messageId)
            .executeTakeFirstOrThrow(),
        ),
        revokedGrants: handed.revokedGrants,
        run: runFromRow(activeRun),
        wasDuplicate: false,
      });
    }
  }
  const parentsLockedForQueue = !(
    request.source.kind === "platform" && request.source.cause === taskQuestionCause
  );
  const queued =
    executionValid && policy === "queue"
      ? await ensureQueuedRun(transaction, thread, {
          ...(request.maintenance ? { maintenance: request.maintenance } : {}),
          hasPendingWork: inputRow.state === "pending",
          parentsLocked: parentsLockedForQueue,
          validatedRequesterId: request.requestedBy,
        })
      : null;
  if (directToEnsureQueuedRun && queued?.run?.seedInputId !== messageId) {
    await syncTranscriptMessage(transaction, message.id);
    await projectThreadState(transaction, thread.id);
  }
  // Only a live Run stops the account's endpoint moving, so a waiting input can't keep this fence.
  if (request.expectedHarnessRevision !== undefined && !queued?.run)
    throw new OpensteerError({
      code: "conflict",
      reason: "thread-not-accepting-work",
      message: "This task isn't taking new work right now, so nothing was sent.",
    });
  const finalInputRow =
    queued?.run || inputRow.state === "cancelled"
      ? inputRow
      : await transaction
          .selectFrom("threadInputs")
          .selectAll()
          .where("messageId", "=", messageId)
          .executeTakeFirstOrThrow();
  const finalInput = threadInputFromRow(finalInputRow);
  return credited({
    command: queued?.run?.seedInputId === messageId ? queued.command : null,
    disposition:
      queued?.run?.seedInputId === messageId
        ? "run-queued"
        : finalInput.state === "cancelled"
          ? "cancelled"
          : "pending",
    input: finalInput,
    inputQueuePaused: thread.inputQueuePaused,
    message,
    revokedGrants: handed.revokedGrants,
    run: queued?.run?.seedInputId === messageId ? runFromRow(queued.run) : null,
    wasDuplicate: false,
  });
}

/** The platform cause an automation that stopped working is told to its Thread with. */
export const automationStoppedCause = "automation-stopped";
/** The connection whose lineage an input comes from, read from the source the Home verified. */
async function threadInputLineageId(
  transaction: Transaction<DatabaseSchema>,
  source: ThreadInputSource,
): Promise<string | null> {
  switch (source.kind) {
    case "connection":
      return source.connectionId;
    case "agent":
      return bindingAgentConnectionId(transaction, `run:${source.runId}`);
    case "trigger":
      return bindingAgentConnectionId(transaction, `trigger:${source.occurrenceId}`);
    case "watch":
      return bindingAgentConnectionId(transaction, `watch:${source.activationId}`);
    case "platform":
      return source.sourceRunId
        ? bindingAgentConnectionId(transaction, `run:${source.sourceRunId}`)
        : null;
    default:
      return null;
  }
}
/**
 * Work for a connection enters only its own lineage's tasks, or, for an `everything` grant, the
 * person's own tasks. Nothing crosses into another connection's task; the person may type anywhere.
 */
async function assertInputLineage(
  transaction: Transaction<DatabaseSchema>,
  owner: UserId,
  thread: { readonly originConnectionId: string | null; readonly environmentId: string },
  input: { readonly connectionId: string | null; readonly acting: boolean },
): Promise<void> {
  if (input.connectionId === null)
    await assertPersonMayContinue(transaction, owner, thread.originConnectionId);
  // A connection's input also needs the task's computer, read in its standing statement.
  else
    await assertSendEligible(transaction, owner, thread.originConnectionId, input.connectionId, {
      acting: input.acting,
      computer: { environmentId: thread.environmentId },
    });
}
async function resolveThreadInputFacts(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly messageId: MessageId;
    readonly policy: ThreadInputPolicy;
    readonly requestedBy: UserId;
    readonly source: ThreadInputSource;
    readonly targetThread: ThreadRow;
  },
): Promise<ResolvedThreadInputFacts> {
  const { source } = input;
  if (source.kind === "human") {
    const principal = await transaction
      .selectFrom("principals")
      .innerJoin("users", "users.id", "principals.userId")
      .select(["principals.displayName", "principals.id", "principals.userId"])
      .where("principals.kind", "=", "user")
      .where("principals.userId", "=", input.requestedBy)
      .executeTakeFirstOrThrow();
    return {
      actorPrincipalId: principal.id,
      author: MessageAuthorSchema.parse({
        displayName: principal.displayName,
        kind: "human",
        principalId: principal.id,
        ...(principal.userId ? { userId: principal.userId } : {}),
      }),
      authoritySource: {
        kind: "user-session",
        userId: input.requestedBy,
        ...(source.clientSessionId ? { clientSessionId: source.clientSessionId } : {}),
      },
      causalChainId: null,
      kind: "input",
      replyTarget: null,
    };
  }
  if (source.kind === "connection") {
    const chat = source.chat;
    // A chat's message reads through the one sender admission: the bridge is live, it covers
    // this conversation, and this sender may speak under the revision the message was admitted
    // under. Any other connection's message reads its live row in one statement. The task is
    // already locked here, so the row is read, not locked.
    const admitted = chat
      ? await admitBridgeSender(transaction, {
          ownerUserId: input.requestedBy,
          bridgeId: source.connectionId,
          externalUserId: chat.sender.externalUserId,
          expectedRevision: chat.revision,
        })
      : null;
    // A chat that went paused while its message was on the way: the message waits for it.
    if (admitted?.kind === "waiting") throw chatWaitingError();
    const connection =
      admitted?.kind === "admitted"
        ? { id: admitted.connection.agentConnectionId, label: admitted.connection.label }
        : chat
          ? undefined
          : // The connection sending for itself: refused, and told so, while the person has it
            // stopped.
            await readLiveAgentConnectionRow(
              transaction,
              input.requestedBy,
              source.connectionId,
              false,
              { acting: true },
            ).catch((error: unknown) => {
              if (
                error instanceof OpensteerError &&
                error.code === "forbidden" &&
                !(error instanceof AgentStopped)
              )
                return undefined;
              throw error;
            });
    if (!connection)
      throw new OpensteerError({
        code: "forbidden",
        message: "Connected agent source is invalid",
      });
    if (
      chat &&
      (admitted?.kind !== "admitted" ||
        !(await transaction
          .selectFrom("bridgeConversations")
          .select("id")
          .where("id", "=", ChannelConversationIdSchema.parse(chat.conversationId))
          .where("bridgeId", "=", connection.id)
          .executeTakeFirst()))
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "Connected agent source is invalid",
      });
    const actorPrincipalId = await principalIdForUser(transaction, input.requestedBy);
    const owner =
      admitted?.kind === "admitted" && admitted.owner
        ? await transaction
            .selectFrom("principals")
            .select("displayName")
            .where("id", "=", actorPrincipalId)
            .executeTakeFirstOrThrow()
        : null;
    return {
      actorPrincipalId,
      // The person writing from their own linked account is the person; anyone else in a
      // bridge's conversation is named, and is never the person.
      author: MessageAuthorSchema.parse(
        owner
          ? {
              kind: "human",
              displayName:
                outsideName(`${owner.displayName} (via ${connection.label})`, 160) || "Someone",
              principalId: actorPrincipalId,
              userId: input.requestedBy,
            }
          : {
              kind: "connection",
              connectionId: connection.id,
              displayName:
                outsideName(
                  chat ? `${chat.sender.displayName} in ${connection.label}` : connection.label,
                  160,
                ) || "Someone",
            },
      ),
      authoritySource: {
        kind: "connection",
        connectionId: connection.id,
        userId: input.requestedBy,
        // Who wrote it, so that it runs only if they may still speak when its turn comes.
        ...(chat
          ? {
              chat: {
                conversationId: chat.conversationId,
                externalUserId: chat.sender.externalUserId,
              },
            }
          : {}),
      },
      causalChainId: null,
      kind: "input",
      replyTarget: chat
        ? ReplyTargetSchema.parse({ kind: "channel", conversationId: chat.conversationId })
        : null,
    };
  }
  if (source.kind === "agent") {
    const origin = await transaction
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .innerJoin("users", "users.id", "runs.requestedBy")
      .select([
        "runs.actorPrincipalId",
        "runs.causalChainId",
        "runs.id as runId",
        "runs.requestedBy",
        "runs.status",
        "threads.id as threadId",
        "threads.title as threadTitle",
        "users.displayName as requesterName",
      ])
      .where("runs.id", "=", source.runId)
      .executeTakeFirst();
    if (
      !origin ||
      origin.requestedBy !== input.requestedBy ||
      !["starting", "running", "waiting"].includes(origin.status)
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Agent source Run is invalid",
      });
    }
    return {
      actorPrincipalId: origin.actorPrincipalId,
      author: MessageAuthorSchema.parse({
        displayName: origin.threadTitle,
        kind: "agent",
        runId: origin.runId,
        threadId: origin.threadId,
      }),
      authoritySource: {
        kind: "thread-agent",
        runId: origin.runId,
        threadId: origin.threadId,
        userId: input.requestedBy,
      },
      causalChainId: origin.causalChainId,
      kind: "input",
      replyTarget: null,
    };
  }
  if (source.kind === "trigger") {
    const origin = await transaction
      .selectFrom("triggerOccurrences")
      .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
      .select([
        "triggerOccurrences.id as occurrenceId",
        "triggerOccurrences.causalChainId",
        "triggerOccurrences.event",
        "triggerOccurrences.status",
        "triggers.createdBy",
        "triggers.id as triggerId",
        "triggers.name",
      ])
      .where("triggerOccurrences.id", "=", source.occurrenceId)
      .forNoKeyUpdate("triggerOccurrences")
      .forNoKeyUpdate("triggers")
      .executeTakeFirst();
    if (!origin || origin.createdBy !== input.requestedBy || origin.status !== "running") {
      throw new OpensteerError({
        code: "forbidden",
        message: "Automation source is invalid",
      });
    }
    let causalChainId = origin.causalChainId;
    if (!causalChainId) {
      const chain = await transaction
        .insertInto("causalChains")
        .values({
          id: createId("causalChain"),
          rootMessageId: null,
          rootOccurrenceId: origin.occurrenceId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      causalChainId = chain.id;
      await transaction
        .updateTable("triggerOccurrences")
        .set({
          causalChainId,
        })
        .where("id", "=", origin.occurrenceId)
        .where("causalChainId", "is", null)
        .executeTakeFirstOrThrow();
    }
    return {
      actorPrincipalId: await principalIdForUser(transaction, input.requestedBy),
      author: MessageAuthorSchema.parse({
        displayName: origin.name,
        kind: "trigger",
        occurrenceId: origin.occurrenceId,
        source: origin.event.source.kind,
        triggerId: origin.triggerId,
      }),
      authoritySource: {
        kind: "trigger-occurrence",
        occurrenceId: origin.occurrenceId,
        userId: input.requestedBy,
      },
      causalChainId,
      kind: "input",
      replyTarget: null,
    };
  }
  if (source.kind === "watch") {
    const origin = await transaction
      .selectFrom("triggerWatchActivations")
      .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
      .select([
        "triggerWatchActivations.desired",
        "triggerWatchActivations.revisionId",
        "triggers.createdBy",
        "triggers.currentRevisionId",
        "triggers.id as triggerId",
        "triggers.name",
        "triggers.status",
      ])
      .where("triggerWatchActivations.id", "=", source.activationId)
      .executeTakeFirst();
    if (
      !origin ||
      origin.createdBy !== input.requestedBy ||
      origin.desired !== "active" ||
      origin.status !== "active" ||
      origin.triggerId !== source.triggerId ||
      origin.revisionId !== source.revisionId ||
      origin.currentRevisionId !== source.revisionId
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Watch source is invalid",
      });
    }
    return {
      actorPrincipalId: await principalIdForUser(transaction, input.requestedBy),
      author: MessageAuthorSchema.parse({
        activationId: source.activationId,
        displayName: origin.name,
        kind: "watch",
        revisionId: source.revisionId,
        triggerId: source.triggerId,
      }),
      authoritySource: {
        activationId: source.activationId,
        kind: "watch-observation",
        observationId: source.observationId,
        revisionId: source.revisionId,
        triggerId: source.triggerId,
        userId: input.requestedBy,
      },
      causalChainId: await watchObservationCausalChain(
        transaction,
        source.activationId,
        source.observationId,
      ),
      kind: "input",
      replyTarget: null,
    };
  }
  if (source.kind === "automation") {
    const trigger = await transaction
      .selectFrom("triggers")
      .select(["anchorThreadId", "createdBy"])
      .where("id", "=", source.triggerId)
      .executeTakeFirst();
    if (!trigger || trigger.createdBy !== input.requestedBy) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Automation source is invalid",
      });
    }
    await assertAutomationNoticeDestination(
      transaction,
      trigger.anchorThreadId,
      input.targetThread.id,
    );
    return {
      actorPrincipalId: systemPrincipalId,
      author: MessageAuthorSchema.parse({
        cause: automationStoppedCause,
        kind: "platform",
        referenceId: source.triggerId,
      }),
      authoritySource: {
        cause: automationStoppedCause,
        kind: "platform",
        noticeId: source.noticeId,
        referenceId: source.triggerId,
        userId: input.requestedBy,
      },
      causalChainId: null,
      kind: "continuation",
      replyTarget: null,
    };
  }
  const platformAuthor = MessageAuthorSchema.parse({
    cause: source.cause,
    kind: "platform",
    ...(source.referenceId ? { referenceId: source.referenceId } : {}),
  });
  if (!source.sourceRunId) {
    // Work the Home starts on its own is only the first message of the owner's own top-level task.
    // A report starts none, and goes to any of their tasks.
    const target = input.targetThread;
    if (
      target.createdBy !== input.requestedBy ||
      (input.policy !== "report" &&
        (target.parentThreadId !== null ||
          target.originConnectionId !== null ||
          BigInt(target.nextMessageSequence) !== 0n))
    )
      throw new OpensteerError({ code: "forbidden", message: "Platform source is invalid" });
    return {
      actorPrincipalId: systemPrincipalId,
      author: platformAuthor,
      authoritySource: {
        cause: source.cause,
        kind: "platform",
        ...(source.referenceId ? { referenceId: source.referenceId } : {}),
        userId: input.requestedBy,
      },
      causalChainId: null,
      kind: "continuation",
      replyTarget: null,
    };
  }
  const sourceRun = await transaction
    .selectFrom("runs")
    .select(["causalChainId", "replyTarget", "requestedBy"])
    .where("id", "=", source.sourceRunId)
    .executeTakeFirst();
  if (!sourceRun || sourceRun.requestedBy !== input.requestedBy) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Platform source Run is invalid",
    });
  }
  return {
    actorPrincipalId: systemPrincipalId,
    author: platformAuthor,
    authoritySource: {
      cause: source.cause,
      kind: "platform",
      ...(source.referenceId
        ? {
            referenceId: source.referenceId,
          }
        : {}),
      sourceRunId: source.sourceRunId,
      userId: input.requestedBy,
    },
    causalChainId: sourceRun.causalChainId,
    kind: "continuation",
    replyTarget: sourceRun.replyTarget ? ReplyTargetSchema.parse(sourceRun.replyTarget) : null,
  };
}

/** A provider session that has not spoken to its engine yet, made the task's active one. */
export async function createProviderSession(
  transaction: Transaction<DatabaseSchema>,
  session: {
    readonly threadId: ThreadId;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly personalContext: boolean;
    readonly personLineage: boolean;
  },
): Promise<ProviderSessionId> {
  const id = createId("providerSession");
  await transaction
    .insertInto("providerSessions")
    .values({
      active: true,
      bindingGeneration: 0,
      // Its first binding records the identity its engine reports then.
      continuationIdentity: null,
      harnessInstanceId: session.harnessInstanceId,
      id,
      leaseExpiresAt: null,
      leaseTokenHash: null,
      personalContext: session.personalContext,
      personLineage: session.personLineage,
      providerSessionReference: null,
      runnerBootId: null,
      runnerId: null,
      status: "starting",
      stateLayout: "session",
      threadId: session.threadId,
    })
    .executeTakeFirstOrThrow();
  return id;
}

/**
 * The one place a task's choice reaches its work. As a Run is first claimed, under the Thread
 * lock, it takes the task's account, model and access mode, and the task's provider session
 * continues, moves to the chosen account, or gives way (`planSessionTransition`): to the session
 * the task last had on that account, which gets what it missed since, or to a new one that starts
 * with the conversation so far. Until then a choice is only the task's, so it can change at any
 * time and picking back loses nothing.
 *
 * How an earlier Run ended never refuses a later one: a message is sent once whatever became of
 * it, and the next is a new message.
 */
async function startRunOnTaskChoice(
  transaction: Transaction<DatabaseSchema>,
  run: RunRow,
  thread: ThreadRow,
  {
    freshContext,
    pick,
  }: {
    readonly freshContext: boolean;
    /** What its message chooses, as it counts now (`inputPick`). */
    readonly pick: Selectable<ThreadInputTable>["execution"];
  },
): Promise<{
  run: RunRow;
  executionChange?: RunReportContext["executionChange"];
  model?: import("@opensteer/protocol").HarnessModelDescriptor | undefined;
  /** The last Run the session already knows, when it is one the task comes back to. */
  returnedAfter?: number;
}> {
  if (pick) {
    thread = await transaction
      .updateTable("threads")
      .set({
        harnessInstanceId: pick.harnessInstanceId,
        modelSelection: jsonValue(pick.modelSelection),
        accessMode: pick.accessMode ?? thread.accessMode,
        ...(thread.limitRecovery?.autoResume ? { limitRecovery: null } : {}),
        updatedAt: new Date(),
      })
      .where("id", "=", thread.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }
  const lineage = await runContextLineageForRow(transaction, run);
  const active = await transaction
    .selectFrom("providerSessions")
    .select([
      "bindingGeneration",
      "id",
      "continuationIdentity",
      "harnessInstanceId",
      "personalContext",
      "providerSessionReference",
    ])
    .where("threadId", "=", thread.id)
    .where("active", "=", true)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const session = active
    ? {
        ...active,
        resumable: active.providerSessionReference !== null || active.bindingGeneration === 0,
      }
    : null;
  const catalog =
    session && !freshContext
      ? await getHarnessCatalog(transaction, thread.environmentId, thread.harnessInstanceId)
      : null;
  const account = {
    harnessInstanceId: thread.harnessInstanceId,
    continuationIdentity: catalog?.status === "ready" ? catalog.continuationIdentity : null,
  };
  const transition = planSessionTransition({
    session,
    account,
    personalContext: lineage.personalContext,
    freshContext,
  });
  if (session && transition !== "continue") {
    const other = await transaction
      .selectFrom("runs")
      .select("id")
      .where("providerSessionId", "=", session.id)
      .where("id", "!=", run.id)
      .where("status", "in", nonTerminalRunStatuses)
      .executeTakeFirst();
    if (other)
      throw new OpensteerError({
        code: "conflict",
        message: "Waiting for the previous Run on this task's AI session to end",
        retryable: true,
      });
  }
  let providerSessionId = session?.id ?? null;
  let returnedAfter: number | undefined;
  if (session && transition === "rebind")
    await transaction
      .updateTable("providerSessions")
      .set({ harnessInstanceId: thread.harnessInstanceId, updatedAt: new Date() })
      .where("id", "=", session.id)
      .executeTakeFirstOrThrow();
  if (transition === "replace") {
    if (session)
      await transaction
        .updateTable("providerSessions")
        .set({ active: false, updatedAt: new Date() })
        .where("id", "=", session.id)
        .executeTakeFirstOrThrow();
    const earlier =
      session && !freshContext
        ? await earlierSession(transaction, { run, thread, account, ...lineage })
        : null;
    if (earlier) {
      returnedAfter = earlier.runOrdinal;
      await transaction
        .updateTable("providerSessions")
        .set({
          active: true,
          harnessInstanceId: thread.harnessInstanceId,
          updatedAt: new Date(),
        })
        .where("id", "=", earlier.id)
        .executeTakeFirstOrThrow();
    }
    providerSessionId =
      earlier?.id ??
      (await createProviderSession(transaction, {
        threadId: thread.id,
        harnessInstanceId: thread.harnessInstanceId,
        personalContext: lineage.personalContext,
        personLineage: lineage.personLineage,
      }));
  }
  // The Run says what it may do; the task keeps what the person chose.
  const accessMode = modeWithinCeiling(transaction, thread.accessMode);
  const runChoiceUnchanged =
    run.accessMode === accessMode &&
    run.harnessInstanceId === thread.harnessInstanceId &&
    run.providerSessionId === providerSessionId &&
    isDeepStrictEqual(run.modelSelection, thread.modelSelection);
  const started = runChoiceUnchanged
    ? run
    : await transaction
        .updateTable("runs")
        .set({
          accessMode,
          harnessInstanceId: thread.harnessInstanceId,
          modelSelection: jsonValue(thread.modelSelection),
          providerSessionId,
        })
        .where("id", "=", run.id)
        .returningAll()
        .executeTakeFirstOrThrow();
  if (pick || providerSessionId !== session?.id || transition === "rebind")
    await publishThreadSummary(transaction, thread.id);
  // Freeze the actual transition with portable history, once at claim.
  // A fresh start, a new lineage or a same-session rebind is distinct.
  if (freshContext) return { run: started, executionChange: { kind: "clear" } };
  if (transition === "continue" && catalog?.status === "ready") {
    const selection = started.modelSelection;
    return {
      run: started,
      model: findModel(catalog.models, selection),
    };
  }
  if (
    transition !== "replace" ||
    (session &&
      (session.personalContext !== lineage.personalContext ||
        // Its own account opened it: nothing the person chose, so nothing the thread has to say.
        (!session.resumable && session.harnessInstanceId === thread.harnessInstanceId)))
  )
    return { run: started, ...(returnedAfter === undefined ? {} : { returnedAfter }) };
  const previousAccount =
    session?.harnessInstanceId ??
    (
      await transaction
        .selectFrom("providerSessions")
        .select("harnessInstanceId")
        .where("threadId", "=", thread.id)
        .where("active", "=", false)
        .orderBy("updatedAt", "desc")
        .limit(1)
        .executeTakeFirst()
    )?.harnessInstanceId;
  const accounts = await transaction
    .selectFrom("harnessInstances")
    .select(["id", "driverKind", "environmentId"])
    .where("id", "in", [previousAccount ?? thread.harnessInstanceId, thread.harnessInstanceId])
    .execute();
  // A forked or rewound task has no session to hand over: its first Run on the same AI is no change.
  if (!session && (previousAccount ?? thread.harnessInstanceId) === thread.harnessInstanceId)
    return { run: started };
  const from = accounts.find((a) => a.id === previousAccount);
  const to = accounts.find((a) => a.id === thread.harnessInstanceId);
  return {
    run: started,
    executionChange: {
      kind: "handoff",
      from: from?.driverKind ?? null,
      to: to?.driverKind ?? null,
      // Accounts are a computer's own, and a task leaves its computer only for the main one.
      ...(from && to && from.environmentId !== to.environmentId ? { toMainComputer: true } : {}),
    },
    ...(returnedAfter === undefined ? {} : { returnedAfter }),
  };
}
export async function ensureQueuedRun(
  transaction: Transaction<DatabaseSchema>,
  thread: ThreadRow,
  options: {
    readonly maintenance?: import("@opensteer/core").RunMaintenance;
    readonly hasPendingWork?: boolean;
    readonly parentsLocked?: boolean;
    readonly validatedRequesterId?: UserId;
    /** The account whose usage limit was just reached: what would run on it now does not start. */
    readonly exhaustedAccount?: ThreadRow["harnessInstanceId"];
  } = {},
): Promise<{
  readonly command: CommandRow | null;

  readonly run: RunRow | null;
}> {
  if (thread.status === "archived" || thread.inputQueuePaused || thread.doneAt)
    return { command: null, run: null };
  // One read covers both an existing queued Run and any active predecessor.
  const nonTerminalRuns = await transaction
    .selectFrom("runs")
    .selectAll()
    .where("threadId", "=", thread.id)
    .where("status", "in", nonTerminalRunStatuses)
    .execute();
  const existing = nonTerminalRuns.find((run) => run.status === "queued");
  if (existing) return { command: null, run: existing };
  // Follow-ups remain inputs until their predecessor ends. They do not reserve
  // a Run, charge its budget, or take the task's choice while waiting.
  if (nonTerminalRuns.length > 0) return { command: null, run: null };
  if (!options.hasPendingWork) {
    const pending = await transaction
      .selectFrom("threadWorkInputs")
      .select("messageId")
      .where("threadId", "=", thread.id)
      .where("state", "=", "pending")
      .limit(1)
      .executeTakeFirst();
    if (!pending) return { command: null, run: null };
  }
  const session = await transaction
    .selectFrom("providerSessions")
    .select("id")
    .where("threadId", "=", thread.id)
    .where("active", "=", true)
    .executeTakeFirst();
  await lockRunProjectionRows(transaction, {
    runIds: [],
    threadIds: [thread.id],
    ...(options.parentsLocked ? { parentsLocked: true } : {}),
  });
  let seed:
    | (Selectable<ThreadInputTable> & {
        readonly messageKind: MessageKind;
        readonly messageSequence: string;
        readonly authorIsHuman: boolean;
      })
    | undefined;
  for (let attempt = 0; attempt < threadInputMaxPendingEntries; attempt += 1) {
    // lockRunProjectionRows above already locked every pending thread_inputs row for this Thread.
    let candidate = await transaction
      .selectFrom("threadWorkInputs as threadInputs")
      .innerJoin("messages", "messages.id", "threadInputs.messageId")
      .selectAll("threadInputs")
      .select([
        "messages.kind as messageKind",
        "messages.sequence as messageSequence",
        sql<boolean>`messages.author->>'kind' = 'human'`.as("authorIsHuman"),
        sql<boolean>`exists (
          select 1 from thread_inputs lease
          where lease.thread_id = ${thread.id}
            and lease.state = 'pending'
            and lease.queue_rank <= thread_inputs.queue_rank
            and lease.edit_lease_expires_at > ${executionDate(transaction)}
        )`.as("leaseBlocked"),
      ])
      .where("threadInputs.threadId", "=", thread.id)
      .where("threadInputs.state", "=", "pending")
      .orderBy("threadInputs.queueRank", "asc")
      .limit(1)
      .executeTakeFirst();
    if (!candidate || candidate.leaseBlocked) return { command: null, run: null };
    if (
      candidate.authoritySource?.kind === "platform" &&
      ((candidate.authoritySource.cause === taskQuestionCause &&
        !(await taskQuestionNoticeIsPending(transaction, candidate.messageId))) ||
        (typeof candidate.authoritySource.noticeId === "string" &&
          !(await automationNoticeIsNews(transaction, candidate.authoritySource.noticeId))))
    ) {
      const cancelled = await transaction
        .updateTable("threadInputs")
        .set({
          state: "cancelled",
          cancelReason: "withdrawn",
          updatedAt: new Date(),
        })
        .where("messageId", "=", candidate.messageId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await refreshChangedInput(transaction, thread, cancelled);
      continue;
    }
    if (candidate.assignmentId) {
      const assignment = await transaction
        .selectFrom("delegations")
        .select("status")
        .where("id", "=", candidate.assignmentId)
        .executeTakeFirst();
      const cancelledLineage = await assignmentWasCancelled(transaction, candidate.assignmentId);
      if (
        assignment?.status === "completed" &&
        !cancelledLineage &&
        candidate.policy === "queue" &&
        candidate.authoritySource.kind !== "platform"
      ) {
        // A follow-up queued while the result Run was live still starts a turn after it ends,
        // as it would had it arrived after settlement. Platform continuations belong to the work.
        const unbound = await transaction
          .updateTable("threadInputs")
          .set({ assignmentId: null, updatedAt: new Date() })
          .where("messageId", "=", candidate.messageId)
          .returningAll()
          .executeTakeFirstOrThrow();
        candidate = {
          ...unbound,
          messageKind: candidate.messageKind,
          messageSequence: candidate.messageSequence,
          authorIsHuman: candidate.authorIsHuman,
          leaseBlocked: false,
        };
      } else if (assignment && (assignment.status !== "open" || cancelledLineage)) {
        const cancelled = await transaction
          .updateTable("threadInputs")
          .set({
            cancelReason: "assignment-cancelled",
            state: "cancelled",
            updatedAt: new Date(),
          })
          .where("messageId", "=", candidate.messageId)
          .where("state", "=", "pending")
          .returningAll()
          .executeTakeFirst();
        if (cancelled) {
          await refreshInputQueue(transaction, thread.id, cancelled.messageId);
        }
        continue;
      }
    }
    const authorityValid =
      options.validatedRequesterId === candidate.requestedBy
        ? true
        : await threadExecutionIsAvailableToUser(transaction, thread.id, candidate.requestedBy);
    if (!authorityValid) {
      const cancelled = await transaction
        .updateTable("threadInputs")
        .set({
          cancelReason: "execution-authority-unavailable",
          state: "cancelled",
          updatedAt: new Date(),
        })
        .where("threadId", "=", thread.id)
        .where("requestedBy", "=", candidate.requestedBy)
        .where("state", "=", "pending")
        .where("policy", "=", "queue")
        .returningAll()
        .execute();
      for (const row of cancelled) {
        await refreshInputQueue(transaction, thread.id, row.messageId);
      }
      continue;
    }
    // The Run would work for the task's connection, else this input's: the input must still be
    // one that connection may send here (a narrowing can take that away), and the connection it
    // works for must still delegate. Work that no longer qualifies is cancelled, never run.
    const candidateConnectionId = thread.originConnectionId ?? candidate.connectionId;
    let waiting = false;
    if (
      !(await assertSendEligible(
        transaction,
        candidate.requestedBy,
        thread.originConnectionId,
        candidate.connectionId,
        { acting: false },
      )
        .then(() =>
          candidateConnectionId
            ? // Still holding the task's computer: a narrowing cancels the work, never runs it.
              liveDelegatingConnection(transaction, candidate.requestedBy, candidateConnectionId, {
                computer: { environmentId: thread.environmentId },
              })
            : null,
        )
        .then(
          () => chatSenderMaySpeak(transaction, candidate),
          (error: unknown) => {
            waiting = connectionIsWaiting(error);
            return false;
          },
        ))
    ) {
      // A paused chat's work waits: it stays queued, and so does everything behind it.
      if (candidateConnectionId && waiting) break;
      const cancelled = await transaction
        .updateTable("threadInputs")
        .set({ cancelReason: "authority-revoked", state: "cancelled", updatedAt: new Date() })
        .where("messageId", "=", candidate.messageId)
        .where("state", "=", "pending")
        .returningAll()
        .executeTakeFirst();
      if (cancelled) await refreshInputQueue(transaction, thread.id, cancelled.messageId);
      continue;
    }
    seed = candidate;
    break;
  }
  if (!seed) return { command: null, run: null };
  thread = inputChoice(thread, await inputPick(transaction, thread, seed));
  if (thread.harnessInstanceId === options.exhaustedAccount) return { command: null, run: null };
  const connectionId = thread.originConnectionId ?? seed.connectionId;
  // Until it starts, a Run shows the task's choice and the session it would continue; it starts
  // on the choice then (`startRunOnTaskChoice`). Compaction is of its own session.
  const providerSessionId = options.maintenance
    ? options.maintenance.providerSessionId
    : (session?.id ?? null);
  const runId = createId("run");
  // Whoever starts a chat, its first reply is its hello to the person.
  let personWaited = seed.authorIsHuman || (thread.chat && Number(thread.nextRunOrdinal) === 0);
  const runRow = await transaction
    .insertInto("runs")
    .values({
      ...(connectionId ? { connectionId } : {}),
      accessMode: modeWithinCeiling(transaction, thread.accessMode),
      ...(options.maintenance ? { maintenance: options.maintenance } : {}),
      activationInputId: seed.messageId,
      assignmentId: seed.assignmentId,
      actorPrincipalId: seed.actorPrincipalId,
      authoritySource: seed.authoritySource,
      causalChainId: seed.causalChainId,
      completedAt: null,
      environmentId: thread.environmentId,
      harnessInstanceId: thread.harnessInstanceId,
      id: runId,
      modelSelection: thread.modelSelection,
      providerSessionId,
      replyTarget: seed.replyTarget,
      requestedBy: seed.requestedBy,
      runOrdinal: thread.nextRunOrdinal,
      startedAt: null,
      status: "queued",
      threadId: thread.id,
      seedInputId: seed.messageId,
      personWaited,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  if (!personWaited && seed.messageKind === "continuation")
    personWaited = await recordPersonWaited(transaction, runId);
  const payload = {
    runId,
    threadId: thread.id,
    type: "run.execute",
  } as const;
  const command = await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId: seed.actorPrincipalId,
      authoritySource: seed.authoritySource,
      dispatcherId: null,
      environmentId: thread.environmentId,
      id: createId("command"),
      idempotencyKey: `run:${runId}`,
      lastError: null,
      payload: jsonValue(payload),
      requestedBy: seed.requestedBy,
      runId,
      status: "pending",
      threadId: thread.id,
      type: payload.type,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const { nextMessageSequence } = await transaction
    .updateTable("threads")
    .set((expression) => ({
      nextRunOrdinal: expression("nextRunOrdinal", "+", 1),
      ...(options.maintenance ? {} : { updatedAt: new Date() }),
    }))
    .where("id", "=", thread.id)
    .returning("nextMessageSequence")
    .executeTakeFirstOrThrow();
  await placeQueuedMessage(transaction, thread, seed.messageId, runId, {
    nextMessageSequence,
    currentSequence: seed.messageSequence,
  });
  await commitPersonalMutation(transaction, async (tx, mutation) => {
    mutation.react({ type: "continuationsChanged" });
    if (!options.maintenance) {
      mutation.ownWorkChanged(thread.id);
      await writeExecutionItem(tx, mutation, {
        id: `run:${runId}`,
        kind: "run",
        threadId: thread.id,
        runId,
        nodeId: null,
        attemptId: null,
        createdAt: runRow.createdAt,
        visible: true,
        isTurnStart: false,
        view: { status: "queued", personWaited },
      });
    }
  });
  await publishRunQueue(transaction, thread.id, runId);
  await projectThreadState(transaction, thread.id, new Date(), true);
  return { command, run: runRow };
}

/**
 * The work still waiting its turn, in the order the next Run takes it. A
 * message that seeds a queued Run stays `pending` until that Run claims it,
 * but the Run already owns it: it is transcript, not queue, and nothing may
 * steer, withdraw or move it.
 */
async function waitingThreadInputs(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
): Promise<Selectable<ThreadInputTable>[]> {
  return transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("threadId", "=", threadId)
    .where("policy", "=", "queue")
    .where("state", "=", "pending")
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("runs")
            .select("runs.id")
            .whereRef("runs.seedInputId", "=", "threadInputs.messageId")
            .where("runs.status", "in", nonTerminalRunStatuses),
        ),
      ),
    )
    .orderBy("queueRank", "asc")
    .orderBy("messageId", "asc")
    .limit(threadInputMaxPendingEntries)
    .execute();
}

/**
 * A queued Message joins the conversation where a Run takes it, after
 * everything the Thread said while it waited, rather than where it was sent.
 * Callers hold the Thread lock, so the next sequence is theirs alone.
 */
async function placeQueuedMessage(
  transaction: Transaction<DatabaseSchema>,
  thread: Pick<ThreadRow, "environmentId" | "id">,
  messageId: MessageId,
  runId: RunId,
  preloaded?: { readonly nextMessageSequence: string; readonly currentSequence: string },
): Promise<void> {
  const nextMessageSequence =
    preloaded?.nextMessageSequence ??
    (
      await transaction
        .selectFrom("threads")
        .select("nextMessageSequence")
        .where("id", "=", thread.id)
        .executeTakeFirstOrThrow()
    ).nextMessageSequence;
  const currentSequence =
    preloaded?.currentSequence ??
    (
      await transaction
        .selectFrom("messages")
        .select("sequence")
        .where("id", "=", messageId)
        .executeTakeFirstOrThrow()
    ).sequence;
  let moved = false;
  if (BigInt(currentSequence) !== BigInt(nextMessageSequence) - 1n) {
    await transaction
      .updateTable("messages")
      .set({
        sequence: nextMessageSequence,
      })
      .where("id", "=", messageId)
      .executeTakeFirstOrThrow();
    await transaction
      .updateTable("threads")
      .set({
        nextMessageSequence: sql`next_message_sequence + 1`,
      })
      .where("id", "=", thread.id)
      .executeTakeFirstOrThrow();
    moved = true;
  }
  return syncTranscriptMessage(transaction, messageId, {
    runId,
    move: moved,
  });
}
/**
 * The wake a schedule already has waiting in the task, in the same words. However many of its times
 * pass before the task can start, it wakes it once, as a computer that was offline runs it once.
 */
function sameScheduledWake(
  transaction: Transaction<DatabaseSchema>,
  wake: {
    readonly content: readonly ContentPart[];
    readonly occurrenceId: Extract<
      EnqueueThreadInputRequest["source"],
      { kind: "trigger" }
    >["occurrenceId"];
    readonly threadId: ThreadId;
  },
): Promise<Selectable<ThreadInputTable> | undefined> {
  return transaction
    .selectFrom("threadInputs")
    .innerJoin("messages", "messages.id", "threadInputs.messageId")
    .innerJoin("triggerOccurrences", (join) =>
      join.on("triggerOccurrences.id", "=", wake.occurrenceId),
    )
    .selectAll("threadInputs")
    .where("threadInputs.threadId", "=", wake.threadId)
    .where("threadInputs.policy", "=", "queue")
    .where("threadInputs.state", "=", "pending")
    .where(sql<boolean>`trigger_occurrences.event->'source'->>'kind' = 'schedule'`)
    .where(sql<boolean>`messages.author->>'triggerId' = trigger_occurrences.trigger_id`)
    .where("messages.content", "=", jsonValue(wake.content))
    .orderBy("threadInputs.queueRank")
    .limit(1)
    .executeTakeFirst();
}
async function replayThreadInput(
  transaction: Transaction<DatabaseSchema>,
  row: Selectable<ThreadInputTable>,
): Promise<EnqueuedThreadInput> {
  const messageRow = await transaction
    .selectFrom("messages")
    .selectAll()
    .where("id", "=", row.messageId)
    .executeTakeFirstOrThrow();
  const steerCommand = row.steerCommandId
    ? await transaction
        .selectFrom("commands")
        .selectAll()
        .where("id", "=", row.steerCommandId)
        .executeTakeFirstOrThrow()
    : null;
  let runRow = messageRow.runId
    ? await transaction
        .selectFrom("runs")
        .selectAll()
        .where("id", "=", messageRow.runId)
        .executeTakeFirst()
    : undefined;
  if (!runRow && row.policy === "queue") {
    const queued = transaction
      .selectFrom("runs")
      .selectAll()
      .where("threadId", "=", row.threadId)
      .where("status", "=", "queued");
    runRow = await queued.where("seedInputId", "=", row.messageId).executeTakeFirst();
  }
  const executeCommand =
    !steerCommand &&
    runRow?.status === "queued" &&
    row.policy === "queue" &&
    runRow.seedInputId === row.messageId
      ? await transaction
          .selectFrom("commands")
          .selectAll()
          .where("runId", "=", runRow.id)
          .where("type", "=", "run.execute")
          .executeTakeFirstOrThrow()
      : null;
  const command = steerCommand ?? executeCommand;
  return {
    command,
    disposition: steerCommand
      ? "steering"
      : row.policy === "queue" && runRow?.status === "queued"
        ? "run-queued"
        : row.state === "cancelled"
          ? "cancelled"
          : "pending",
    input: threadInputFromRow(row),
    message: messageFromRow(messageRow),
    revokedGrants: [],
    run: runRow ? runFromRow(runRow) : null,
    wasDuplicate: true,
  };
}
async function assignmentReturnGroup(
  transaction: Transaction<DatabaseSchema>,
  assignment: Pick<
    Selectable<DelegationTable>,
    | "origin"
    | "parentThreadId"
    | "parentRunId"
    | "parentOccurrenceId"
    | "parentWatchActivationId"
    | "parentAssignmentId"
  > & {
    readonly causalChainId: CausalChainId;
    readonly requestedBy: UserId;
  },
) {
  return transaction
    .selectFrom("delegations")
    .innerJoin("runs as childRun", "childRun.id", "delegations.childRunId")
    .innerJoin("threads as childThread", "childThread.id", "delegations.childThreadId")
    .selectAll("delegations")
    .where("delegations.parentThreadId", "=", assignment.parentThreadId)
    .where("delegations.origin", "=", assignment.origin)
    .where(
      "delegations.parentRunId",
      assignment.parentRunId === null ? "is" : "=",
      assignment.parentRunId,
    )
    .where(
      "delegations.parentOccurrenceId",
      assignment.parentOccurrenceId === null ? "is" : "=",
      assignment.parentOccurrenceId,
    )
    .where(
      "delegations.parentWatchActivationId",
      assignment.parentWatchActivationId === null ? "is" : "=",
      assignment.parentWatchActivationId,
    )
    .where(
      "delegations.parentAssignmentId",
      assignment.parentAssignmentId === null ? "is" : "=",
      assignment.parentAssignmentId,
    )
    .where("childRun.causalChainId", "=", assignment.causalChainId)
    .where("childRun.requestedBy", "=", assignment.requestedBy)
    .orderBy("delegations.createdAt", "asc")
    .orderBy("delegations.id", "asc")
    .execute();
}
async function lockAssignmentReturn(
  transaction: Transaction<DatabaseSchema>,
  assignmentId: AssignmentId,
  forDelivery = false,
) {
  const observed = await transaction
    .selectFrom("delegations")
    .innerJoin("threads as childThread", "childThread.id", "delegations.childThreadId")
    .innerJoin("threads as parentThread", "parentThread.id", "delegations.parentThreadId")
    .innerJoin("runs as childRun", "childRun.id", "delegations.childRunId")
    .selectAll("delegations")
    .select(["childRun.causalChainId", "childRun.requestedBy"])
    .where("delegations.id", "=", assignmentId)
    .executeTakeFirst();
  if (!observed) return null;
  const group = await assignmentReturnGroup(transaction, observed);
  const observedParent = forDelivery
    ? await liveThreadAssignment(transaction, observed.parentThreadId)
    : undefined;
  // A busy parent can receive the result in its current turn. Fence its Run before either Thread.
  const recipient = forDelivery
    ? await transaction
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", observed.parentThreadId)
        .where("status", "=", "running")
        .forNoKeyUpdate()
        .executeTakeFirst()
    : undefined;
  const resultRunId = recipient?.id;
  const threadIds = [
    ...new Set([observed.parentThreadId, ...group.map(({ childThreadId }) => childThreadId)]),
  ];
  await transaction
    .selectFrom("threads")
    .select("id")
    .where("id", "in", threadIds)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  const lockedGroup = await assignmentReturnGroup(transaction, observed);
  if (lockedGroup.some(({ id }) => !group.some((member) => member.id === id)))
    throw new TransactionScopeChanged();
  const parentAssignment = forDelivery
    ? await liveThreadAssignment(transaction, observed.parentThreadId)
    : undefined;
  if (
    parentAssignment?.id !== observedParent?.id ||
    parentAssignment?.resultRunId !== observedParent?.resultRunId
  )
    throw new TransactionScopeChanged();
  const lockProjection = resultRunId ? lockRunProjectionRows : lockThreadProjectionParents;
  await lockProjection(transaction, {
    threadIds,
    runIds: [...group.map(({ childRunId }) => childRunId), ...(resultRunId ? [resultRunId] : [])],
    assignmentIds: [
      ...group.map(({ id }) => id),
      ...(parentAssignment ? [parentAssignment.id] : []),
    ],
  });
  const assignment = await transaction
    .selectFrom("delegations")
    .selectAll()
    .where("id", "=", assignmentId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  return {
    assignment,
    observed,
    group: lockedGroup,
    resultRunId,
    parentAssignment,
  };
}
async function waitingAssignmentReturn(
  transaction: Transaction<DatabaseSchema>,
  messageId: MessageId,
) {
  return transaction
    .selectFrom("threadInputs")
    .selectAll()
    .where("messageId", "=", messageId)
    .where("state", "=", "pending")
    .where("runId", "is", null)
    .where("steerCommandId", "is", null)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          // A Run stopped before it began gave its message back.
          selectFrom("runs")
            .select("id")
            .whereRef("seedInputId", "=", "threadInputs.messageId")
            .where("status", "in", nonTerminalRunStatuses),
        ),
      ),
    )
    .executeTakeFirst();
}
async function assignmentReturnMembers(
  transaction: Transaction<DatabaseSchema>,
  messageId: MessageId,
) {
  return transaction
    .selectFrom("delegations")
    .innerJoin("threads", "threads.id", "delegations.childThreadId")
    .innerJoin("runs", "runs.id", "delegations.childRunId")
    .select([
      "delegations.id",
      "delegations.childThreadId",
      "delegations.status",
      "delegations.resultText",
      "threads.title",
      "runs.requestedBy",
    ])
    .where("delegations.resultMessageId", "=", messageId)
    .where("delegations.resultReason", "is", null)
    .orderBy("delegations.createdAt", "asc")
    .orderBy("delegations.id", "asc")
    .execute();
}
type AssignmentReturnMember = Awaited<ReturnType<typeof assignmentReturnMembers>>[number];
const assignmentReturnMaxBytes = 64 * 1_024;
function assignmentReturnContent(
  members: readonly AssignmentReturnMember[],
  maxBytes = assignmentReturnMaxBytes,
) {
  const entries = members.map((member) => ({
    header: `Task ${member.status}: ${member.title}\nTask: ${member.childThreadId} · Delegation: ${member.id}`,
    result: member.status === "cancelled" ? "" : (member.resultText ?? ""),
    pointer: `\n\n[Result shortened. Read the rest with opensteer_delegation_status (delegationId: ${member.id}) or opensteer_task_read (taskId: ${member.childThreadId}).]`,
  }));
  const content = (results: readonly string[]) => [
    {
      type: "text" as const,
      text: results.join("\n\n"),
    },
  ];
  const full = content(
    entries.map(({ header, result }) => (result ? `${header}\n\n${result}` : header)),
  );
  const serializedBytes = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8") - 2;
  if (Buffer.byteLength(JSON.stringify(full), "utf8") <= maxBytes)
    return MessageContentSchema.parse(full);
  const needsPreview = entries.map(
    ({ result, pointer }) => serializedBytes(result) > serializedBytes(pointer),
  );
  const minimal = entries.map(({ header, result, pointer }, index) =>
    result ? `${header}\n\n${needsPreview[index] ? pointer : result}` : header,
  );
  const fixedBytes = Buffer.byteLength(JSON.stringify(content(minimal)), "utf8");
  const allowance = Math.max(
    0,
    Math.floor((maxBytes - fixedBytes) / needsPreview.filter(Boolean).length),
  );
  return MessageContentSchema.parse(
    content(
      entries.map(({ header, result, pointer }, index) => {
        if (!needsPreview[index]) return minimal[index]!;
        if (serializedBytes(result) <= allowance + serializedBytes(pointer))
          return `${header}\n\n${result}`;
        let low = 0;
        let high = result.length;
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          if (serializedBytes(result.slice(0, middle)) <= allowance) low = middle;
          else high = middle - 1;
        }
        return `${header}\n\n${result.slice(0, surrogateSafeCut(result, low))}${pointer}`;
      }),
    ),
  );
}
async function rewriteAssignmentReturn(
  transaction: Transaction<DatabaseSchema>,
  input: Selectable<ThreadInputTable>,
  members: readonly AssignmentReturnMember[],
  mayGrow = false,
): Promise<void> {
  const readable: AssignmentReturnMember[] = [];
  for (const member of members) {
    if (
      member.status === "cancelled" ||
      (await threadExecutionIsAvailableToUser(
        transaction,
        member.childThreadId,
        member.requestedBy,
      ))
    ) {
      readable.push(member);
    } else {
      const unavailable = await transaction
        .updateTable("delegations")
        .set((expression) => ({
          resultMessageId: null,
          resultStatus: "undeliverable",
          resultReason: "execution-authority-unavailable",
          completedAt: new Date(),
          revision: expression("revision", "+", 1),
          updatedAt: new Date(),
        }))
        .where("id", "=", member.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      markDelegationTaskWorkChanged(transaction, unavailable);
      await publishAssignmentSummaries(transaction, unavailable);
    }
  }
  if (!readable.length) return withdrawAssignmentReturn(transaction, input);
  const currentMessage = await transaction
    .selectFrom("messages")
    .select("content")
    .where("id", "=", input.messageId)
    .executeTakeFirstOrThrow();
  const content = assignmentReturnContent(
    readable,
    mayGrow
      ? assignmentReturnMaxBytes
      : Math.min(
          assignmentReturnMaxBytes,
          Buffer.byteLength(JSON.stringify(currentMessage.content)),
        ),
  );
  await assertThreadInputCapacity(
    transaction,
    input.threadId,
    Buffer.byteLength(JSON.stringify(content)),
    input.policy,
    input.messageId,
  );
  await transaction
    .updateTable("threadInputs")
    .set({
      requestFingerprint: createHash("sha256").update(JSON.stringify(content)).digest("base64url"),
      updatedAt: new Date(),
    })
    .where("messageId", "=", input.messageId)
    .returningAll()
    .executeTakeFirstOrThrow();
  const message = await transaction
    .updateTable("messages")
    .set({
      content: jsonValue(content),
    })
    .where("id", "=", input.messageId)
    .returningAll()
    .executeTakeFirstOrThrow();
  await refreshInputQueue(transaction, input.threadId, message.id);
}
async function withdrawAssignmentReturn(
  transaction: Transaction<DatabaseSchema>,
  input: Selectable<ThreadInputTable>,
) {
  const pending = await transaction
    .updateTable("threadInputs")
    .set({
      state: "cancelled",
      cancelReason: "withdrawn",
      updatedAt: new Date(),
    })
    .where("messageId", "=", input.messageId)
    .returningAll()
    .executeTakeFirstOrThrow();
  return refreshInputQueue(transaction, input.threadId, pending.messageId);
}
async function deliverAssignmentReturnTransaction(
  transaction: Transaction<DatabaseSchema>,
  assignmentId: AssignmentId,
): Promise<void | { readonly heldUntil: number }> {
  const locked = await lockAssignmentReturn(transaction, assignmentId, true);
  if (!locked) return;
  const { assignment, parentAssignment, resultRunId } = locked;
  if (assignment.status === "open" || assignment.resultStatus !== "pending") return;
  // An empty result has nothing to return and wakes nobody. A parent task still
  // receives it below: it needs the completion to continue and settle.
  if (
    assignment.status === "completed" &&
    assignment.resultText === "" &&
    assignment.parentAssignmentId === null
  ) {
    const settled = await transaction
      .updateTable("delegations")
      .set((expression) => ({
        completedAt: new Date(),
        resultStatus: "delivered",
        resultWaits: jsonValue([]),
        revision: expression("revision", "+", 1),
        updatedAt: new Date(),
      }))
      .where("id", "=", assignmentId)
      .where("resultStatus", "=", "pending")
      .returningAll()
      .executeTakeFirstOrThrow();
    markDelegationTaskWorkChanged(transaction, settled);
    return publishAssignmentSummaries(transaction, settled);
  }
  const [worker, parent, requester] = await Promise.all([
    transaction
      .selectFrom("threads")
      .select(["id", "title"])
      .where("id", "=", assignment.childThreadId)
      .executeTakeFirstOrThrow(),
    transaction
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", assignment.parentThreadId)
      .executeTakeFirstOrThrow(),
    transaction
      .selectFrom("runs")
      .select(["causalChainId", "requestedBy"])
      .where("id", "=", assignment.childRunId)
      .executeTakeFirstOrThrow(),
  ]);
  // The work that asked for this result has ended; only its own Thread still
  // cares, and that Thread was told when its work was stopped.
  const parentAssignmentEnded =
    assignment.parentAssignmentId !== null &&
    parentAssignment?.id !== assignment.parentAssignmentId;
  const executionValid =
    !parentAssignmentEnded &&
    parent.status !== "archived" &&
    (await threadExecutionIsAvailableToUser(transaction, parent.id, requester.requestedBy)) &&
    (assignment.status === "cancelled" ||
      (await threadExecutionIsAvailableToUser(transaction, worker.id, requester.requestedBy)));
  if (!executionValid) {
    const updated = await transaction
      .updateTable("delegations")
      .set((expression) => ({
        completedAt: new Date(),
        resultReason: parentAssignmentEnded
          ? "parent-assignment-terminal"
          : "execution-authority-unavailable",
        resultStatus: "undeliverable",
        resultWaits: jsonValue([]),
        revision: expression("revision", "+", 1),
        updatedAt: new Date(),
      }))
      .where("id", "=", assignmentId)
      .where("resultStatus", "=", "pending")
      .returningAll()
      .executeTakeFirstOrThrow();
    markDelegationTaskWorkChanged(transaction, updated);
    return publishAssignmentSummaries(transaction, updated);
  }
  for (const wait of assignment.resultWaits) {
    if (wait.expiresAt <= Date.now()) continue;
    try {
      await assertThreadCaller(transaction, wait.authority, {
        threadId: assignment.childThreadId,
        readOnly: true,
      });
      await transaction
        .updateTable("delegations")
        .set({
          resultAttemptedAt: new Date(),
        })
        .where("id", "=", assignment.id)
        .execute();
      // A caller is still waiting to read this result itself; it stays pending
      // until that wait ends, read here in the same transaction as the decision.
      return { heldUntil: wait.expiresAt };
    } catch (error) {
      if (!(error instanceof OpensteerError && error.code === "forbidden")) throw error;
    }
  }
  // An explicit cancellation already answered the parent. A child stopped independently
  // has a result Run and needs to tell the parent it will not finish. Stop holds an ordinary
  // parent's queue; a chat's goes on, so there what the person stopped waits for its next turn
  // instead of starting one. So does a task's after a Stop from its linked chat, and that of every
  // task the Stop reached below: whatever it had handed out by then waits, also a result just on
  // its way back. The Stop stands at each of them (`stopTask`), however its work was handed out.
  const policy =
    parent.doneAt ||
    (await stoppedFromChat(transaction, parent.id, assignment.createdAt)) ||
    (assignment.status === "cancelled" &&
      (!assignment.resultRunId ||
        (parent.chat && (await runStoppedByPerson(transaction, assignment.resultRunId)))))
      ? "report"
      : "queue";
  const member: AssignmentReturnMember = {
    id: assignment.id,
    childThreadId: worker.id,
    title: worker.title,
    status: assignment.status,
    resultText: assignment.resultText,
    requestedBy: requester.requestedBy,
  };
  const siblings = locked.group.filter(
    ({ resultMessageId, resultReason }) => resultMessageId !== null && resultReason === null,
  );
  for (const messageId of new Set(siblings.map(({ resultMessageId }) => resultMessageId))) {
    if (!messageId) continue;
    const waiting = await waitingAssignmentReturn(transaction, messageId);
    if (
      !waiting ||
      waiting.policy !== policy ||
      waiting.requestedBy !== requester.requestedBy ||
      waiting.assignmentId !== (parentAssignment?.id ?? null) ||
      !isDeepStrictEqual(waiting.replyTarget, assignment.replyTarget)
    )
      continue;
    const members = [...(await assignmentReturnMembers(transaction, messageId)), member];
    // Results are shortened to fit, but each still names its task: a full message takes no more.
    if (
      Buffer.byteLength(JSON.stringify(assignmentReturnContent(members)), "utf8") >
      assignmentReturnMaxBytes
    )
      continue;
    const updated = await transaction
      .updateTable("delegations")
      .set((expression) => ({
        completedAt: new Date(),
        resultMessageId: messageId,
        resultReason: null,
        resultStatus: "delivered",
        resultWaits: jsonValue([]),
        revision: expression("revision", "+", 1),
        updatedAt: new Date(),
      }))
      .where("id", "=", assignment.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    markDelegationTaskWorkChanged(transaction, updated);
    await rewriteAssignmentReturn(transaction, waiting, members, true);
    if (policy === "queue" && resultRunId)
      await deliverConversationInputsInTransaction(transaction, resultRunId, "result");
    await publishAssignmentSummaries(transaction, updated);
    return;
  }
  const content = assignmentReturnContent([member]);
  await assertThreadInputCapacity(
    transaction,
    parent.id,
    Buffer.byteLength(JSON.stringify(content), "utf8"),
    policy,
  );
  const messageId = createId("message");
  const source = {
    cause: "assignment-result",
    kind: "platform",
    referenceId: assignment.id,
  } as const;
  const messageRow = await transaction
    .insertInto("messages")
    .values({
      actorPrincipalId: systemPrincipalId,
      author: jsonValue(MessageAuthorSchema.parse(source)),
      content: jsonValue(content),
      id: messageId,
      kind: "continuation",
      runId: null,
      sequence: parent.nextMessageSequence,
      threadId: parent.id,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const returnRunId = assignment.resultRunId ?? assignment.childRunId;
  const returnConnectionId = returnRunId
    ? await bindingAgentConnectionId(transaction, `run:${returnRunId}`)
    : null;
  await transaction
    .insertInto("threadInputs")
    .values({
      ...(returnConnectionId ? { connectionId: returnConnectionId } : {}),
      actorPrincipalId: systemPrincipalId,
      // The parent's work receives the result, as any input into its Thread would.
      assignmentId: parentAssignment?.id ?? null,
      authoritySource: jsonValue({
        ...source,
        sourceRunId: assignment.resultRunId ?? assignment.childRunId,
        userId: requester.requestedBy,
      }),
      cancelReason: null,
      causalChainId: requester.causalChainId,
      deliveredAt: null,
      idempotencyKey: `assignment-return:${assignment.id}`,
      messageId,
      policy,
      queueRank: parent.nextMessageSequence,
      replyTarget: assignment.replyTarget ? jsonValue(assignment.replyTarget) : null,
      requestedBy: requester.requestedBy,
      requestFingerprint: createHash("sha256").update(JSON.stringify(content)).digest("base64url"),
      runId: null,
      state: "pending",
      steerCommandId: null,
      threadId: parent.id,
      updatedAt: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await transaction
    .updateTable("threads")
    .set({
      nextMessageSequence: sql`next_message_sequence + 1`,
      updatedAt: new Date(),
    })
    .where("id", "=", parent.id)
    .executeTakeFirstOrThrow();
  const updated = await transaction
    .updateTable("delegations")
    .set((expression) => ({
      completedAt: new Date(),
      resultMessageId: messageId,
      resultReason: null,
      resultStatus: "delivered",
      resultWaits: jsonValue([]),
      revision: expression("revision", "+", 1),
      updatedAt: new Date(),
    }))
    .where("id", "=", assignment.id)
    .where("resultStatus", "=", "pending")
    .returningAll()
    .executeTakeFirstOrThrow();
  markDelegationTaskWorkChanged(transaction, updated);
  await refreshInputQueue(transaction, parent.id, messageRow.id);
  if (policy === "queue") {
    if (resultRunId)
      await deliverConversationInputsInTransaction(transaction, resultRunId, "result");
    else await ensureQueuedRun(transaction, parent);
  }
  await publishAssignmentSummaries(transaction, updated);
}
async function assignmentResultReader(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly assignmentId: AssignmentId;
    readonly authority: ThreadCallerAuthority;
  },
) {
  await lockThreadCaller(transaction, input.authority);
  const locked = await lockAssignmentReturn(transaction, input.assignmentId);
  if (!locked)
    throw new OpensteerError({
      code: "forbidden",
      message: "Delegation is unavailable",
    });
  const { assignment } = locked;
  const authority = input.authority;
  // Both ends of a delegation must be visible to the reader, not only the task that did the work.
  for (const threadId of [assignment.parentThreadId, assignment.childThreadId])
    await assertThreadCaller(transaction, authority, { threadId, readOnly: true });
  if (
    !(await threadExecutionIsAvailableToUser(
      transaction,
      assignment.childThreadId,
      authority.userId,
    ))
  )
    throw new OpensteerError({
      code: "forbidden",
      message: "Delegation is unavailable",
    });
  const requester = await transaction
    .selectFrom("runs")
    .select("requestedBy")
    .where("id", "=", assignment.childRunId)
    .executeTakeFirstOrThrow();
  const assigner =
    requester.requestedBy === authority.userId &&
    (authority.kind === "run"
      ? assignment.origin === "run" && assignment.parentRunId === authority.scope.runId
      : authority.kind === "trigger"
        ? assignment.parentOccurrenceId === authority.scope.occurrenceId
        : authority.kind === "watch"
          ? assignment.parentWatchActivationId === authority.scope.activationId
          : false);
  return {
    assignment,
    assigner,
  };
}

/**
 * How long a hold outlives its wait's own deadline: the waiter still has to
 * recheck its authority and read the result after the wait resolves. The wait
 * releases its hold when it ends; this bounds only a waiter that never does.
 */
const assignmentResultWaitGraceMs = 30_000;
export function beginAssignmentResultWait(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly assignmentId: AssignmentId;
    readonly authority: ThreadCallerAuthority;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<string | null> {
  return commitPersonalMutation(
    database,
    async (transaction) => {
      const { assignment, assigner } = await assignmentResultReader(transaction, input);
      if (!assigner || assignment.resultStatus !== "pending") return null;
      const id = randomUUID();
      const now = Date.now();
      await transaction
        .updateTable("delegations")
        .set({
          resultWaits: jsonValue([
            ...assignment.resultWaits.filter(({ expiresAt }) => expiresAt > now),
            {
              id,
              authority: input.authority,
              expiresAt:
                now + Math.min(100_000, Math.max(1, input.timeoutMs)) + assignmentResultWaitGraceMs,
            },
          ]),
        })
        .where("id", "=", assignment.id)
        .execute();
      await assertThreadCaller(transaction, input.authority, {
        threadId: assignment.childThreadId,
        readOnly: true,
      });
      input.signal?.throwIfAborted();
      return id;
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}
export async function endAssignmentResultWait(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly assignmentId: AssignmentId;
    readonly waitId: string;
  },
): Promise<void> {
  await commitPersonalMutation(
    database,
    async (transaction, mutation) => {
      const locked = await lockAssignmentReturn(transaction, input.assignmentId);
      if (!locked) return;
      await transaction
        .updateTable("delegations")
        .set({
          resultWaits: jsonValue(
            locked.assignment.resultWaits.filter(({ id }) => id !== input.waitId),
          ),
        })
        .where("id", "=", input.assignmentId)
        .execute();
      // The wait held the return back; its owner delivers it if the attempt below fails.
      wakeAssignmentReturnOnCommit(transaction, mutation, locked.assignment);
    },
    (error) => error instanceof TransactionScopeChanged,
  );
  await drainAssignmentReturn(database, input.assignmentId);
}

/** Startup holds the Deployment's exclusive Host lease; no waiter survived it. */
export async function recoverAssignmentResultWaits(
  database: Kysely<DatabaseSchema>,
): Promise<void> {
  await commitPersonalMutation(database, async (transaction) => {
    const waits = await transaction
      .selectFrom("delegations")
      .select("id")
      .where(sql<boolean>`result_waits <> '[]'::jsonb`)
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute();
    if (waits.length)
      await transaction
        .updateTable("delegations")
        .set({
          resultWaits: jsonValue([]),
        })
        .where(
          "id",
          "in",
          waits.map(({ id }) => id),
        )
        .execute();
  });
}

/**
 * For a connected agent waiting on a child task: the newest delegation of that task whose parent
 * the connection may also read, and its result. A connection never assigned the work, so reading
 * it delivers nothing and leaves the parent's automatic return alone; it is a plain read.
 */
export function readConnectionChildResult(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly authority: Extract<ThreadCallerAuthority, { kind: "connection" }>;
    readonly childThreadId: ThreadId;
  },
) {
  const { authority, childThreadId } = input;
  return withPersonalReadTransaction(database, async (transaction) => {
    await requirePersonalOwner(transaction, authority.userId);
    const scope = await connectionTaskReadScope(transaction, authority);
    const row = await transaction
      .selectFrom("delegations")
      .innerJoin("threads as parent", "parent.id", "delegations.parentThreadId")
      .selectAll("delegations")
      .where("delegations.childThreadId", "=", childThreadId)
      .where("parent.createdBy", "=", authority.userId)
      .$if(scope === "selected", (query) =>
        query.where("parent.originConnectionId", "=", authority.connectionId),
      )
      .orderBy("delegations.createdAt", "desc")
      .orderBy("delegations.id", "desc")
      .limit(1)
      .executeTakeFirst();
    if (
      !row ||
      !(await threadExecutionIsAvailableToUser(transaction, childThreadId, authority.userId))
    )
      return undefined;
    return {
      assignment: await assignmentSummaryInTransaction(transaction, row, {
        connectionAuthority: authority,
        ownerVerified: true,
        scope,
      }),
      result: row.resultText,
    };
  });
}

/** Reading and automatic return share the same Thread and Assignment fences. */
export function readAssignmentResult(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly assignmentId: AssignmentId;
    readonly authority: ThreadCallerAuthority;
    readonly connectionAuthority?: Extract<ThreadCallerAuthority, { kind: "connection" }>;
    readonly signal?: AbortSignal;
  },
) {
  return commitPersonalMutation(
    database,
    async (transaction) => {
      let { assignment, assigner } = await assignmentResultReader(transaction, input);
      const authority = input.authority;

      let result = assignment.resultText;
      if (assigner && assignment.status !== "open") {
        let canRead =
          assignment.resultMessageId === null || assignment.resultReason === "read-by-assigner";
        if (assignment.resultMessageId && assignment.resultReason !== "read-by-assigner") {
          const waiting = await waitingAssignmentReturn(transaction, assignment.resultMessageId);
          if (waiting) {
            canRead = true;
            const remaining = (
              await assignmentReturnMembers(transaction, waiting.messageId)
            ).filter(({ id }) => id !== assignment.id);
            if (remaining.length) {
              await rewriteAssignmentReturn(transaction, waiting, remaining);
            } else {
              await withdrawAssignmentReturn(transaction, waiting);
            }
          }
        }
        if (canRead && assignment.resultReason !== "read-by-assigner") {
          assignment = await transaction
            .updateTable("delegations")
            .set((expression) => ({
              completedAt: new Date(),
              resultStatus: "delivered",
              resultReason: "read-by-assigner",
              resultWaits: jsonValue([]),
              revision: expression("revision", "+", 1),
              updatedAt: new Date(),
            }))
            .where("id", "=", assignment.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          markDelegationTaskWorkChanged(transaction, assignment);
          await publishAssignmentSummaries(transaction, assignment);
        }
        if (!canRead) result = null;
      }
      await assertThreadCaller(transaction, authority, {
        threadId: assignment.childThreadId,
        readOnly: true,
      });
      input.signal?.throwIfAborted();
      return {
        assignment: await assignmentSummaryInTransaction(
          transaction,
          assignment,
          input.connectionAuthority
            ? { connectionAuthority: input.connectionAuthority, ownerVerified: true }
            : undefined,
        ),
        result,
      };
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}

/**
 * Delivers one Assignment's return if it is still pending. A failed attempt is
 * recorded so the row waits behind the others; a full parent inbox is an
 * ordinary wait (`"waiting"`), a live synchronous reader holds it (`"held"`),
 * anything else also surfaces to the caller.
 */
export async function drainAssignmentReturn(
  database: Kysely<DatabaseSchema>,
  assignmentId: AssignmentId,
): Promise<"settled" | "waiting" | "held"> {
  const outcome = await drainAssignmentReturnOutcome(database, assignmentId);
  return outcome.status;
}

async function drainAssignmentReturnOutcome(
  database: Kysely<DatabaseSchema>,
  assignmentId: AssignmentId,
): Promise<{ readonly status: "settled" | "waiting" | "held"; readonly heldUntil?: number }> {
  try {
    const outcome = await commitPersonalMutation(
      database,
      (transaction) => deliverAssignmentReturnTransaction(transaction, assignmentId),
      (error) => error instanceof TransactionScopeChanged,
    );
    return outcome ? { status: "held", heldUntil: outcome.heldUntil } : { status: "settled" };
  } catch (error) {
    await database
      .updateTable("delegations")
      .set({
        resultAttemptedAt: new Date(),
      })
      .where("id", "=", assignmentId)
      .where("resultStatus", "=", "pending")
      .execute();
    if (isTaskInboxFull(error)) return { status: "waiting" };
    throw error;
  }
}
export interface AssignmentReturnDrain {
  readonly failures: readonly {
    readonly assignmentId: AssignmentId;
    readonly error: unknown;
  }[];
  /** Returns still pending behind a full parent inbox. */
  readonly waiting: number;
  /** Returns a live synchronous reader holds, and when the first such hold ends. */
  readonly held: number;
  readonly heldUntil: Date | null;
  /** Returns that left the pending set in this pass. */
  readonly settled: number;
  /** The batch was full: more pending returns may be behind it. */
  readonly more: boolean;
}

/** The outbox retry: one return that cannot be delivered never holds back the rest. */
export async function drainPendingAssignmentReturns(
  database: Kysely<DatabaseSchema>,
  limit = 100,
): Promise<AssignmentReturnDrain> {
  const candidates = await database
    .selectFrom("delegations")
    .select("id")
    .where("status", "!=", "open")
    .where("resultStatus", "=", "pending")
    .orderBy(sql`result_attempted_at asc nulls first`)
    .orderBy("createdAt", "asc")
    .limit(Math.max(1, Math.min(limit, 1_000)))
    .execute();

  const failures: {
    readonly assignmentId: AssignmentId;
    readonly error: unknown;
  }[] = [];
  let waiting = 0,
    settled = 0,
    held = 0,
    heldUntil: number | null = null;
  for (const candidate of candidates) {
    try {
      const outcome = await drainAssignmentReturnOutcome(database, candidate.id);
      if (outcome.status === "waiting") waiting++;
      else if (outcome.status === "held") {
        held++;
        if (outcome.heldUntil !== undefined)
          heldUntil = Math.min(heldUntil ?? outcome.heldUntil, outcome.heldUntil);
      } else settled++;
    } catch (error) {
      failures.push({
        assignmentId: candidate.id,
        error,
      });
    }
  }
  return {
    failures,
    waiting,
    held,
    // From the transactions that decided each hold, never filtered by a later
    // clock: a hold that already ended reads as due, so its owner runs again.
    heldUntil: heldUntil === null ? null : new Date(heldUntil),
    settled,
    more: candidates.length === Math.max(1, Math.min(limit, 1_000)),
  };
}

function canonicalDelegateThreadRequest(
  input: DelegateThreadRequest,
): Readonly<Record<string, unknown>> {
  return {
    ...(input.callerIntent
      ? {
          callerIntent: input.callerIntent,
        }
      : {}),
    accessMode: input.accessMode,
    createdBy: input.createdBy,
    environmentId: input.environmentId,
    harnessInstanceId: input.harnessInstanceId,
    idempotencyKey: input.idempotencyKey,
    modelSelection: input.modelSelection,
    origin: input.origin,
    task: input.task,
    ...(input.threadId
      ? {
          threadId: input.threadId,
        }
      : {}),
    title: input.title,
    ...(input.topLevel ? { topLevel: true } : {}),
    ...(input.titleSource && input.titleSource !== "chosen"
      ? {
          titleSource: input.titleSource,
        }
      : {}),
    type: "thread.delegate",
  };
}
/**
 * An automation's notice goes where its owner finds it: its anchor, or the
 * task at the top above an anchor that runs in its own linked task.
 */
async function assertAutomationNoticeDestination(
  transaction: Transaction<DatabaseSchema>,
  anchorThreadId: ThreadId,
  targetThreadId: ThreadId,
): Promise<void> {
  if ((await topLevelThread(transaction, anchorThreadId))?.threadId === targetThreadId) return;
  // A task above may have moved to the top since the notice was addressed; the
  // sender reads the destination again.
  if (await descendsByParentLink(transaction, anchorThreadId, targetThreadId))
    throw new OpensteerError({
      code: "conflict",
      message: "The automation's task moved; address its notice again",
      retryable: true,
    });
  throw new OpensteerError({ code: "forbidden", message: "Automation source is invalid" });
}

/**
 * Work that may reopen a Done task without the person: an automation's notice
 * addressed to it, or queued work from a task linked under it, such as a
 * monitor that runs in its own task and reports what it found. A task at the
 * top is the person's own: marking its delegator Done ended the delegation it
 * worked, so it reaches a Done task as any other does.
 */
async function sourceReopensDoneTask(
  transaction: Transaction<DatabaseSchema>,
  source: ThreadInputSource,
  policy: "report" | "queue" | "steer",
  threadId: ThreadId,
): Promise<boolean> {
  if (policy !== "queue") return false;
  if (source.kind === "automation") return true;
  const sourceThread =
    source.kind === "agent"
      ? await transaction
          .selectFrom("runs")
          .select("threadId")
          .where("id", "=", source.runId)
          .executeTakeFirst()
      : source.kind === "trigger"
        ? await transaction
            .selectFrom("triggerOccurrences")
            .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
            .select("triggers.anchorThreadId as threadId")
            .where("triggerOccurrences.id", "=", source.occurrenceId)
            .executeTakeFirst()
        : source.kind === "watch"
          ? await transaction
              .selectFrom("triggerWatchActivations")
              .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
              .select("triggers.anchorThreadId as threadId")
              .where("triggerWatchActivations.id", "=", source.activationId)
              .executeTakeFirst()
          : undefined;
  return (
    sourceThread !== undefined && descendsByParentLink(transaction, sourceThread.threadId, threadId)
  );
}
async function findCommandByIdempotency(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  requestedBy: UserId,
  idempotencyKey: string,
): Promise<CommandRow | undefined> {
  return database
    .selectFrom("commands")
    .selectAll()
    .where("requestedBy", "=", requestedBy)
    .where("idempotencyKey", "=", idempotencyKey)
    .executeTakeFirst();
}
const delegationIntentPayloadSchema = z.object({
  callerIntent: z
    .object({
      requestId: z.string(),
      requestFingerprint: z.string(),
    })
    .optional(),
  createdBy: z.string(),
  origin: z.unknown(),
  type: z.literal("thread.delegate"),
});
async function delegationCallerIntentMatches(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  input: DelegateThreadRequest,
  storedPayload: unknown,
): Promise<boolean> {
  const intent = input.callerIntent;
  const stored = delegationIntentPayloadSchema.safeParse(storedPayload);
  if (
    !intent ||
    !stored.success ||
    stored.data.createdBy !== input.createdBy ||
    !isDeepStrictEqual(stored.data.origin, input.origin)
  )
    return false;
  // A Watch retries the same observation under a fresh transport request id.
  if (stored.data.callerIntent)
    return stored.data.callerIntent.requestFingerprint === intent.requestFingerprint;

  // Previous releases kept caller intent in the admission ledger, while the
  // command payload included a derived title whose algorithm can change.
  let receipt:
    | {
        readonly requestFingerprint: string;
      }
    | undefined;
  switch (input.origin.kind) {
    case "run":
      receipt = await database
        .selectFrom("agentControlRequests")
        .select("requestFingerprint")
        .where("runId", "=", input.origin.parentRunId)
        .where("sourceThreadId", "=", input.origin.parentThreadId)
        .where("requestId", "=", intent.requestId)
        .where("action", "=", "thread.delegate")
        .executeTakeFirst();
      break;
    case "trigger":
      receipt = await database
        .selectFrom("triggerControlRequests")
        .select("requestFingerprint")
        .where("occurrenceId", "=", input.origin.occurrenceId)
        .where("requestId", "=", intent.requestId)
        .where("action", "=", "thread.delegate")
        .executeTakeFirst();
      break;
    case "watch":
      break;
  }
  return receipt?.requestFingerprint === intent.requestFingerprint;
}
async function replayDelegatedThread(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  input: DelegateThreadRequest,
  payload: Readonly<Record<string, unknown>>,
): Promise<DelegatedThreadResult | undefined> {
  const command = await findCommandByIdempotency(database, input.createdBy, input.idempotencyKey);
  if (!command) return undefined;
  if (
    !["thread.create", "thread.delegate"].includes(command.type) ||
    !command.threadId ||
    !(input.callerIntent
      ? await delegationCallerIntentMatches(database, input, command.payload)
      : isDeepStrictEqual(command.payload, payload))
  ) {
    throw idempotencyConflict(input.idempotencyKey);
  }
  const taskInput = await database
    .selectFrom("threadInputs")
    .select("messageId")
    .where("threadId", "=", command.threadId)
    .where("requestedBy", "=", input.createdBy)
    .where("idempotencyKey", "=", `${input.idempotencyKey}:task`)
    .executeTakeFirstOrThrow();
  const [threadRow, delegationRow] = await Promise.all([
    database
      .selectFrom("threads")
      .selectAll()
      .select([
        threadPendingRequestsSelection,
        threadVisitSelection,
        threadProviderSessionSelection,
        threadContinuationIdentitySelection,
      ])
      .where("id", "=", command.threadId)
      .executeTakeFirstOrThrow(),
    database
      .selectFrom("delegations")
      .selectAll()
      .where("initialInputMessageId", "=", taskInput.messageId)
      .executeTakeFirstOrThrow(),
  ]);
  const runRow = await database
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", delegationRow.childRunId)
    .executeTakeFirstOrThrow();
  const [messageRow, inputRow, executeCommand] = await Promise.all([
    database
      .selectFrom("messages")
      .selectAll()
      .where("id", "=", runRow.seedInputId)
      .executeTakeFirstOrThrow(),
    database
      .selectFrom("threadInputs")
      .selectAll()
      .where("messageId", "=", runRow.seedInputId)
      .executeTakeFirstOrThrow(),
    database
      .selectFrom("commands")
      .selectAll()
      .where("runId", "=", runRow.id)
      .where("type", "=", "run.execute")
      .executeTakeFirstOrThrow(),
  ]);
  return {
    assignment: await assignmentSummaryInTransaction(database, delegationRow),
    command: executeCommand,
    input: threadInputFromRow(inputRow),
    message: messageFromRow(messageRow),
    run: runFromRow(runRow),
    thread: threadFromRow(threadRow),
    wasDuplicate: true,
  };
}
export async function findDelegatedThreadByIdempotency(
  database: Kysely<DatabaseSchema>,
  input: DelegateThreadRequest,
): Promise<DelegatedThreadResult | null> {
  return (
    (await replayDelegatedThread(database, input, canonicalDelegateThreadRequest(input))) ?? null
  );
}
async function watchObservationCausalChain(
  transaction: Transaction<DatabaseSchema>,
  activationId: TriggerWatchActivationId,
  observationId: string,
): Promise<CausalChainId> {
  const existing = await transaction
    .selectFrom("causalChains")
    .select("id")
    .where("rootWatchActivationId", "=", activationId)
    .where("rootWatchObservationId", "=", observationId)
    .executeTakeFirst();
  if (existing) return existing.id;
  return (
    await transaction
      .insertInto("causalChains")
      .values({
        id: createId("causalChain"),
        rootMessageId: null,
        rootOccurrenceId: null,
        rootWatchActivationId: activationId,
        rootWatchObservationId: observationId,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}

/** Reserve both caller and child-input identities before execution fences; see ./lock-order.ts. */
export async function lockDelegationIdempotency(
  transaction: Transaction<DatabaseSchema>,
  input: Pick<DelegateThreadRequest, "createdBy" | "idempotencyKey">,
): Promise<void> {
  for (const key of [input.idempotencyKey, `${input.idempotencyKey}:task`].sort()) {
    await lockCommandIdempotency(transaction, input.createdBy, key);
  }
}
export async function delegateThreadInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: DelegateThreadRequest,
): Promise<DelegatedThreadResult> {
  const task = ContentPartSchema.array().min(1).parse(input.task);
  const request = {
    ...input,
    task,
  };
  const requestPayload = canonicalDelegateThreadRequest(request);
  await lockDelegationIdempotency(transaction, input);
  const existing = await replayDelegatedThread(transaction, request, requestPayload);
  if (existing) return existing;

  await requirePersonalOwner(transaction, input.createdBy);
  const observedTarget = input.threadId
    ? await transaction
        .selectFrom("threads")
        .select([
          "id",
          "environmentId",
          "harnessInstanceId",
          "modelSelection",
          "purpose",
          "status",
          "inputQueuePaused",
          "inputQueuePausedBy",
        ])
        .where("id", "=", input.threadId)
        .executeTakeFirst()
    : null;
  if (input.threadId && !observedTarget) {
    throw new OpensteerError({
      code: "not_found",
      message: "Target task not found",
    });
  }
  if (
    observedTarget &&
    (observedTarget.id === input.origin.parentThreadId ||
      observedTarget.environmentId !== input.environmentId ||
      observedTarget.harnessInstanceId !== input.harnessInstanceId ||
      !isDeepStrictEqual(observedTarget.modelSelection, input.modelSelection) ||
      observedTarget.purpose === "voice" ||
      observedTarget.status === "archived" ||
      (observedTarget.inputQueuePaused && !observedTarget.inputQueuePausedBy))
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "Target task is not available for this delegation",
    });
  }
  // Handing out work never lifts a person's Stop by itself; the agent is told what does.
  if (observedTarget?.inputQueuePaused)
    throw new OpensteerError({
      code: "conflict",
      message:
        "The person stopped this task. Once they want it to go on, release it with opensteer_task_resume and delegate again.",
    });
  let parentRunReplyTarget: ReplyTarget | null = null;
  let parentAssignmentId: AssignmentId | null = null;
  if (input.origin.kind === "run") {
    const parentRun = await transaction
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select([
        "runs.assignmentId",
        "runs.replyTarget",
        "runs.requestedBy",
        "runs.status",
        "runs.threadId",
      ])
      .where("runs.id", "=", input.origin.parentRunId)
      .forNoKeyUpdate("runs")
      .executeTakeFirst();
    if (
      !parentRun ||
      parentRun.threadId !== input.origin.parentThreadId ||
      parentRun.requestedBy !== input.createdBy ||
      !["starting", "running", "waiting"].includes(parentRun.status)
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Parent Run is invalid",
      });
    }
    parentRunReplyTarget = parentRun.replyTarget
      ? ReplyTargetSchema.parse(parentRun.replyTarget)
      : null;
    parentAssignmentId = parentRun.assignmentId;
  }
  let parentTriggerId: TriggerId | null = null;
  if (input.origin.kind === "trigger") {
    const occurrence = await transaction
      .selectFrom("triggerOccurrences")
      .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
      .select([
        "triggerOccurrences.status",
        "triggers.anchorThreadId",
        "triggers.createdBy",
        "triggers.id as triggerId",
      ])
      .where("triggerOccurrences.id", "=", input.origin.occurrenceId)
      .forNoKeyUpdate("triggerOccurrences")
      .executeTakeFirst();
    if (
      !occurrence ||
      occurrence.anchorThreadId !== input.origin.parentThreadId ||
      occurrence.createdBy !== input.createdBy ||
      occurrence.status !== "running"
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Parent automation is invalid",
      });
    }
    parentTriggerId = occurrence.triggerId;
  }
  const insertThread = await prepareThreadInsertion(
    transaction,
    {
      createdBy: input.createdBy,
      environmentId: input.environmentId,
      harnessInstanceId: input.harnessInstanceId,
    },
    input.expectedHarnessRevision,
  );
  const lockedThreads = await transaction
    .selectFrom("threads")
    .select([
      "id",
      "lineageRootThreadId",
      "purpose",
      "doneAt",
      "folder",
      "environmentId",
      "harnessInstanceId",
    ])
    .where("id", "in", [input.origin.parentThreadId, ...(input.threadId ? [input.threadId] : [])])
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  if (input.threadId && lockedThreads.find(({ id }) => id === input.threadId)?.doneAt) {
    throw new OpensteerError({
      code: "conflict",
      message: "This task is Done. Reopen it first.",
    });
  }
  const parent = lockedThreads.find(({ id }) => id === input.origin.parentThreadId);
  if (!parent) {
    throw new OpensteerError({
      code: "conflict",
      message: "Parent task changed during delegation",
    });
  }
  // For a new task, and for one it has, whose account `harnessInstanceId` is then.
  await assertAccountOwnerStays(transaction, parent, input.harnessInstanceId);
  // The task's first input re-reads its Trigger under lock. Taking that lock
  // here keeps it after the Threads and before the projection parents below,
  // in the declared order, rather than after them.
  if (parentTriggerId) {
    await transaction
      .selectFrom("triggers")
      .select("id")
      .where("id", "=", parentTriggerId)
      .forNoKeyUpdate()
      .execute();
  }
  if (input.origin.kind === "watch") {
    const activation = await transaction
      .selectFrom("triggerWatchActivations")
      .innerJoin("triggers", "triggers.id", "triggerWatchActivations.triggerId")
      .select([
        "triggerWatchActivations.desired",
        "triggerWatchActivations.revisionId",
        "triggers.anchorThreadId",
        "triggers.createdBy",
        "triggers.currentRevisionId",
        "triggers.status",
      ])
      .where("triggerWatchActivations.id", "=", input.origin.activationId)
      .forNoKeyUpdate("triggerWatchActivations")
      .executeTakeFirst();
    if (
      !activation ||
      activation.anchorThreadId !== input.origin.parentThreadId ||
      activation.createdBy !== input.createdBy ||
      activation.desired !== "active" ||
      activation.status !== "active" ||
      activation.revisionId !== input.origin.revisionId ||
      activation.currentRevisionId !== input.origin.revisionId
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Parent Watch is invalid",
      });
    }
  }
  await assertDelegationDepth(transaction, parent.id);
  // A child inherits its delegator's lineage; read after the delegator's row is locked, so it
  // either precedes a Disconnect that then reaches it, or sees that Disconnect and stops.
  const childConnectionId = await bindingAgentConnectionId(
    transaction,
    input.origin.kind === "run"
      ? `run:${input.origin.parentRunId}`
      : input.origin.kind === "trigger"
        ? `trigger:${input.origin.occurrenceId}`
        : `watch:${input.origin.activationId}`,
  );
  // The child's computer too, in the same standing statement: a lineage delegates only onto a
  // computer it holds (`lineageHoldsComputer`); not held reads as not found.
  if (childConnectionId)
    await liveDelegatingConnection(transaction, input.createdBy, childConnectionId, {
      computer: { environmentId: input.environmentId },
    });
  await lockThreadProjectionParents(transaction, {
    threadIds: [parent.id, ...(input.threadId ? [input.threadId] : [])],
    runIds: input.origin.kind === "run" ? [input.origin.parentRunId] : [],
    assignmentIds: parentAssignmentId ? [parentAssignmentId] : [],
  });
  if (
    input.origin.kind === "run" &&
    parentAssignmentId &&
    !(await runAssignmentAcceptsWork(transaction, input.origin.parentRunId))
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "Parent delegation is finished",
    });
  }
  const actorPrincipalId = await principalIdForUser(transaction, input.createdBy);
  const threadId = input.threadId ?? createId("thread");
  if (input.threadId) {
    const [open, busy, queuedInput] = await Promise.all([
      transaction
        .selectFrom("delegations")
        .select("id")
        .where("childThreadId", "=", threadId)
        .where("status", "=", "open")
        .executeTakeFirst(),
      transaction
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", threadId)
        .where("status", "in", nonTerminalRunStatuses)
        .executeTakeFirst(),
      // Reports are context for a later turn, not work that occupies the Thread.
      transaction
        .selectFrom("threadInputs")
        .select("messageId")
        .where("threadId", "=", threadId)
        .where("state", "=", "pending")
        .where("policy", "<>", "report")
        .executeTakeFirst(),
    ]);
    if (open) {
      throw new OpensteerError({
        code: "conflict",
        details: {
          assignmentId: open.id,
        },
        message: `Task ${threadId} is still working on delegation ${open.id}. Send corrections with opensteer_task_send, or cancel that delegation with opensteer_delegation_cancel before giving the task new work.`,
      });
    }
    if (busy || queuedInput) {
      throw new OpensteerError({
        code: "conflict",
        message: "Target task is still busy",
      });
    }
  }
  const reusedRow = input.threadId
    ? await transaction
        .selectFrom("threads")
        .selectAll()
        .select(threadVisitSelection)
        .where("id", "=", threadId)
        .where("removedAt", "is", null)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow()
    : null;
  if (reusedRow) {
    await assertLineageCompatibleReuse(transaction, parent.id, reusedRow.id);
    // Delegation never loops: a task above this one is waiting on it, not free to work for it.
    if ((await threadsAbove(transaction, parent.id)).includes(reusedRow.id))
      throw new OpensteerError({
        code: "conflict",
        message: `Task ${reusedRow.id} is above this task. Send to it with opensteer_task_send instead.`,
      });
  }
  // Voice's work goes to the top: a task inside the hidden Voice Thread is out of reach. Either
  // way the delegation below returns its result to the delegator.
  const topLevel = parent.purpose === "voice" || input.topLevel === true;
  // A delegation can move a task inside another to the top; nothing moves one back.
  const promoted = reusedRow !== null && reusedRow.parentThreadId !== null && topLevel;
  const unreadBeforePromotion = promoted ? await unreadTaskContribution(transaction, threadId) : 0;
  const normalizedFolder =
    input.folder !== undefined
      ? normalizeThreadFolder(input.folder)
      : parent.environmentId === input.environmentId
        ? parent.folder
        : undefined;
  if (input.folder !== undefined && !normalizedFolder) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Folder must be a valid relative subfolder or absolute path",
    });
  }
  const threadRow = reusedRow
    ? promoted
      ? await transaction
          .updateTable("threads")
          // A task promoted into its person's list lands at the top, as a new one does.
          .set({
            parentThreadId: null,
            orderKey: taskOrderKeyAt(new Date()),
          })
          .where("id", "=", threadId)
          .returningAll()
          .executeTakeFirstOrThrow()
      : reusedRow
    : await insertThread({
        ...(childConnectionId ? { originConnectionId: childConnectionId } : {}),
        accessMode: ThreadAccessModeSchema.parse(input.accessMode),
        purpose: "task",
        createdByPrincipalId: actorPrincipalId,
        id: threadId,
        lineageRootThreadId: parent.lineageRootThreadId,
        modelSelection: jsonValue(ModelSelectionSchema.parse(input.modelSelection)),
        parentThreadId: topLevel ? null : input.origin.parentThreadId,
        status: deriveThreadStatus({
          earliestActiveRunStatus: null,
          inputQueuePaused: false,
          lastRunFailed: false,
        }),
        title: outsideName(input.title, 240) || "Task",
        titleSource: input.titleSource ?? "chosen",
        icon: null,
        iconSource: "provisional",
        ...(normalizedFolder ? { folder: normalizedFolder } : {}),
      });
  // A new worker in a lineage without the person's personal context never has a personal
  // session, not even its first (none is queried for the person's own work). A reused one keeps
  // its own until its next Run starts on its choice.
  if (!reusedRow)
    await createProviderSession(transaction, {
      threadId: threadRow.id,
      harnessInstanceId: threadRow.harnessInstanceId,
      personalContext: await lineagePersonalContext(transaction, childConnectionId),
      personLineage: childConnectionId === null,
    });
  await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId,
      authoritySource: jsonValue({
        kind: "delegation",
        origin: input.origin,
      }),
      dispatcherId: null,
      environmentId: input.environmentId,
      id: createId("command"),
      idempotencyKey: input.idempotencyKey,
      lastError: null,
      payload: jsonValue(requestPayload),
      requestedBy: input.createdBy,
      runId: null,
      status: "succeeded",
      threadId,
      type: "thread.delegate",
    })
    .executeTakeFirstOrThrow();
  const selectedSession = await transaction
    .selectFrom("providerSessions")
    .select(["id", "continuationIdentity"])
    .where("threadId", "=", threadRow.id)
    .where("active", "=", true)
    .executeTakeFirst();
  const thread = threadFromRow({
    ...threadRow,
    lastVisitedAt: reusedRow?.lastVisitedAt ?? null,
    latestRunCompletedAt: reusedRow?.latestRunCompletedAt ?? null,
    continuationIdentity: selectedSession?.continuationIdentity ?? null,
    providerSessionId: selectedSession?.id ?? null,
    pendingRequests: threadRow.pendingRequestCount,
  });
  if (promoted) {
    await commitPersonalMutation(transaction, async (tx, mutation) => {
      mutation.count(
        "unreadTaskCount",
        (await unreadTaskContribution(tx, threadId)) - unreadBeforePromotion,
      );
    });
    await republishPendingRequestsShowing(transaction, threadId, "placement");
  }
  if (reusedRow === null || promoted) {
    await publishThreadSummary(transaction, threadId);
  }
  const queued = await enqueueThreadInputInTransaction(transaction, {
    ...(input.origin.kind === "run"
      ? {
          forwardedPlaces: true as const,
        }
      : {}),
    content: task,
    idempotencyKey: `${input.idempotencyKey}:task`,
    policy: "queue",
    requestedBy: input.createdBy,
    source:
      input.origin.kind === "run"
        ? {
            kind: "agent",
            runId: input.origin.parentRunId,
          }
        : input.origin.kind === "trigger"
          ? {
              kind: "trigger",
              occurrenceId: input.origin.occurrenceId,
            }
          : {
              activationId: input.origin.activationId,
              kind: "watch",
              observationId: input.origin.observationId,
              revisionId: input.origin.revisionId,
              triggerId: input.origin.triggerId,
            },
    threadId,
  });
  if (!queued.run || !queued.command || queued.disposition !== "run-queued") {
    throw new OpensteerError({
      code: "internal",
      message: "Delegated Run was not queued",
    });
  }
  const assignmentId = createId("delegation");
  await transaction
    .updateTable("threadInputs")
    .set({
      assignmentId,
    })
    .where("messageId", "=", queued.message.id)
    .executeTakeFirstOrThrow();
  await transaction
    .updateTable("runs")
    .set({
      assignmentId,
    })
    .where("id", "=", queued.run.id)
    .executeTakeFirstOrThrow();
  const delegationRow = await transaction
    .insertInto("delegations")
    .values({
      childRunId: queued.run.id,
      childThreadId: threadId,
      completedAt: null,
      // When it is handed out, not when the transaction began: a Stop from a chat compares.
      createdAt: sql<Date>`clock_timestamp()`,
      finishedAt: null,
      id: assignmentId,
      initialInputMessageId: queued.message.id,
      objective: input.title,
      origin: input.origin.kind,
      parentAssignmentId: input.origin.kind === "run" ? parentAssignmentId : null,
      parentOccurrenceId: input.origin.kind === "trigger" ? input.origin.occurrenceId : null,
      parentRunId: input.origin.kind === "run" ? input.origin.parentRunId : null,
      parentWatchActivationId: input.origin.kind === "watch" ? input.origin.activationId : null,
      parentThreadId: input.origin.parentThreadId,
      replyTarget: parentRunReplyTarget ? jsonValue(parentRunReplyTarget) : null,
      resultAttemptedAt: null,
      resultMessageId: null,
      resultReason: null,
      resultRunId: null,
      resultStatus: "pending",
      resultText: null,
      status: "open",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  markDelegationTaskWorkChanged(transaction, delegationRow);
  await publishAssignmentSummaries(transaction, delegationRow);
  const [assignedInput, assignedRun] = await Promise.all([
    transaction
      .selectFrom("threadInputs")
      .selectAll()
      .where("messageId", "=", queued.message.id)
      .executeTakeFirstOrThrow(),
    transaction
      .selectFrom("runs")
      .selectAll()
      .where("id", "=", queued.run.id)
      .executeTakeFirstOrThrow(),
  ]);
  return {
    assignment: await assignmentSummaryInTransaction(transaction, delegationRow),
    ...queued,
    command: queued.command,
    input: threadInputFromRow(assignedInput),
    run: runFromRow(assignedRun),
    thread,
  };
}

/**
 * A chat's queued message runs only if its sender may still speak there when its turn comes: if
 * "me" was linked to another identity since (the person said the old one is no longer them), or
 * the chat's senders no longer include them, it is cancelled, silently. A paused chat holds it
 * (its own check holds the queue first); anything not from a chat is not asked.
 */
export async function chatSenderMaySpeak(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly authoritySource: Readonly<Record<string, unknown>>;
    readonly connectionId: string | null;
    readonly requestedBy: UserId;
  },
): Promise<boolean> {
  const chat = input.authoritySource["chat"] as { readonly externalUserId?: unknown } | undefined;
  if (!chat || typeof chat.externalUserId !== "string" || input.connectionId === null) return true;
  const admitted = await admitBridgeSender(transaction, {
    ownerUserId: input.requestedBy,
    bridgeId: input.connectionId,
    externalUserId: chat.externalUserId,
  });
  return admitted.kind !== "refused";
}
