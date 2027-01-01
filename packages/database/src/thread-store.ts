import { messageMatches } from "./message-search-index.js";
import { assertRaisedWithinCeiling } from "./access-ceiling.js";
import { companyOf } from "./company.js";
import {
  assertAccountOwnerStays,
  rememberExecutionChoice,
  type HarnessInstanceRecord,
} from "./harness-store.js";
import { outsideName } from "@opensteer/shared/outsideName";
import {
  commitPersonalMutation,
  markOwnWorkChanged,
  wakeExecutionCommands,
  wakeTriggerSchedules,
} from "./personal-mutation.js";
import { refreshInputQueue } from "./waiting-inputs.js";
import { compactionReturnHint, threadReturnHint } from "./compaction-eligibility.js";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import {
  type MessageExecution,
  type TaskPurpose,
  type TaskGroupId,
  type ThreadDoneBy,
} from "@opensteer/core";
import { changedTasksSubquery } from "./changed-tasks.js";
import { connectionRequests } from "./request-agent-response.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import { getThreadNamingInput } from "./execution-store.js";
import { environmentIsAvailableToUser } from "./environment-store.js";
import {
  assertThreadCaller,
  callerAuthoritySource,
  callerThreadId,
  lockLineageConnection,
  lockThreadCaller,
  threadCallerLineageId,
  withThreadCallerTransaction,
  type ThreadCallerAuthority,
} from "./thread-caller.js";
import { assertPersonMayContinue, bindingAgentConnectionId } from "./resource-access.js";
import { admitThreadWrite, requireThreadWriteAuthority } from "./task-done.js";
import { TransactionScopeChanged } from "./connection.js";
import { resumeLimitedThread, usageLimitResumeKey } from "./usage-limit-recovery-store.js";
import { prepareThreadInsertion } from "./thread-insertion.js";
import type { Sequence } from "@opensteer/core";
import {
  type IconName,
  IconNameSchema,
  defaultTaskSymbol,
  type ThreadAccessMode,
  type UserId,
  type EnvironmentId,
  type HarnessInstanceId,
  type ThreadId,
  type ModelSelection,
  type Thread,
  type RunId,
  type TriggerOccurrenceId,
  type TriggerWatchActivationId,
  type TriggerRevisionId,
  type TriggerId,
  type MessageId,
  type PlaceContentPart,
  type ContentPart,
  type ThreadInputPolicy,
  type HarnessId,
  type ThreadInput,
  type Message,
  type Run,
  type AssignmentSummary,
  DEFAULT_THREAD_ACCESS_MODE,
  ThreadAccessModeSchema,
  ThreadTitleSchema,
  GeneratedThreadTitleSchema,
  type ThreadTitleSource,
  OpensteerError,
  ThreadIdSchema,
  type AssignmentId,
  type AssignmentView,
  AssignmentIdSchema,
  createId,
  ModelSelectionSchema,
  type ProviderContinuationIdentity,
  ProviderContinuationIdentitySchema,
  harnessUsageLimitFailureCode,
  nonTerminalRunStatuses,
  normalizeThreadFolder,
} from "@opensteer/core";
import { type CommandRow, type ThreadRow, type DatabaseSchema } from "./schema.js";
import { type RevokedRunGrant } from "./run-grants.js";
import type { BrowserUsageCredit } from "./browser-session-store.js";
import {
  type RunToolAdmissionInput,
  type TriggerControlAdmissionInput,
  type WatchControlAdmissionInput,
  type RunToolAdmissionResult,
  admitRunToolCall as persistRunToolAdmission,
  type TriggerControlAdmissionResult,
  admitTriggerControlRequest as persistTriggerControlAdmission,
  admitRunToolCallInTransaction,
  admitTriggerControlRequestInTransaction,
  admitWatchControlRequestInTransaction,
  type AdmissionMode,
} from "./run-tool-admission.js";
import { type DurableWindow, type HarnessInstanceCatalog } from "@opensteer/protocol";
import { type Transaction, type Kysely, sql } from "kysely";
import {
  findCommandByIdempotency,
  idempotencyConflict,
  boundedLimit,
  boundedWindowLimit,
  boundedWindowBytes,
  decodeWindowCursor,
  encodeWindowCursor,
  safeCount,
  escapeLikePattern,
  lockCommandIdempotency,
  requireExecutionEnvironmentAccess,
  principalIdForUser,
  jsonValue,
  type ChannelLinks,
  lockThreadRow,
} from "./store-primitives.js";
import { assertCompared } from "./store-primitives.js";
import { isDeepStrictEqual } from "node:util";
import {
  keptMessageSql,
  threadPendingRequestsSelection,
  threadVisitSelection,
  threadContextSnapshotSelection,
  threadProviderSessionSelection,
  threadContinuationIdentitySelection,
  threadStartedByOtherSelection,
  threadFromRow,
  threadsFromRows,
  assignmentFromRow,
  messagesFromRows,
} from "./thread-row-mappers.js";
import { boundedSerializedPrefix } from "./message-window.js";
import { republishPendingRequestsShowing } from "./personal-attention-store.js";
import {
  assignmentSummariesInTransaction,
  refreshAssignmentWorkerSummaries,
  lockThreadNameDestinations,
  type CancelAssignmentInput,
  type CancelAssignmentResult,
  cancelAssignmentInTransaction,
  drainAssignmentCancellation,
} from "./assignment-store.js";
import {
  createProviderSession,
  findDelegatedThreadByIdempotency as findDelegatedThreadByIdempotencyInStore,
  delegateThreadInTransaction,
  lockDelegationIdempotency,
  type AssignmentReturnDrain,
  drainPendingAssignmentReturns as drainPendingAssignmentReturnsInStore,
  drainAssignmentReturn as drainAssignmentReturnInStore,
  ensureQueuedRun,
  enqueueThreadInputInTransaction,
  lockThreadInputIdempotency,
  steerThreadInputInTransaction,
  cancelThreadInputInTransaction,
  cancelDisconnectedThreadInputInTransaction,
  moveThreadInputInTransaction,
  readThreadInputQueue,
} from "./thread-inbox.js";
import { connectionTaskReadScope, lineagePersonalContext } from "./resource-access.js";
import { isSidebarTask, sidebarTaskSql } from "./sidebar-task.js";
import { notAListedTask, requireTaskGroup } from "./task-groups.js";
import {
  projectThreadState,
  publishRunQueue,
  publishThreadSummary,
  threadMutationHead,
} from "./thread-status.js";
export interface CreateThreadInput {
  readonly expectedHarnessRevision?: number;
  readonly icon?: IconName;
  readonly authority?: ThreadCallerAuthority;
  readonly accessMode?: ThreadAccessMode;
  readonly createdBy: UserId;
  readonly environmentId: EnvironmentId;
  readonly folder?: string;
  /** The group of the person's that a new sidebar task goes in. */
  readonly groupId?: TaskGroupId;
  readonly chat?: true;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly purpose?: TaskPurpose;
  readonly generateTitle?: true;
  readonly id?: ThreadId;
  readonly idempotencyKey: string;
  readonly modelSelection: ModelSelection;
  readonly parentThreadId?: ThreadId;
  readonly title: string;
}
export interface ThreadCreationResult {
  readonly asOfSequence: Sequence;

  readonly thread: Thread;
  readonly wasDuplicate: boolean;
}
export interface ThreadUpdateResult {
  readonly asOfSequence: Sequence;

  readonly thread: Thread;
}

/**
 * The Host authors attribution: an agent-originated turn carries the source
 * Thread and Run copied from the sending Run's authenticated capability, never
 * a value the sending model supplied.
 */
export interface BridgeChatSource {
  readonly conversationId: string;
  /** The bridge's revision when the message was admitted; any other is refused. */
  readonly revision: number;
  /** Who wrote it on the provider: whether that is the person is read, never claimed. */
  readonly sender: { readonly displayName: string; readonly externalUserId: string };
  /** When it was sent, by the provider's clock. */
  readonly occurredAt?: string;
}
export type ThreadInputSource =
  | {
      readonly kind: "human";
      readonly clientSessionId?: string;
      /** Facts for the agent only: never part of the request's idempotency fingerprint. */
      readonly origin?: import("@opensteer/core").MessageOrigin;
    }
  | {
      readonly kind: "connection";
      readonly connectionId: string;
      /**
       * A message that came through a messaging bridge: the conversation the reply goes back
       * to and who wrote it. Set by the Home from the chat, never from a tool's input.
       */
      readonly chat?: BridgeChatSource;
    }
  | {
      readonly kind: "agent";
      readonly runId: RunId;
    }
  | {
      readonly kind: "trigger";
      readonly occurrenceId: TriggerOccurrenceId;
    }
  | {
      readonly activationId: TriggerWatchActivationId;
      readonly kind: "watch";
      readonly observationId: string;
      readonly revisionId: TriggerRevisionId;
      readonly triggerId: TriggerId;
    }
  | {
      readonly kind: "platform";
      readonly cause: string;
      readonly referenceId?: string;
      /**
       * The Run this continues. Absent, the Home starts the work on its own, as the first message
       * of the owner's own top-level task, or only reports to one of their tasks.
       */
      readonly sourceRunId?: RunId;
    }
  | {
      /**
       * The Host telling an automation's anchor Thread that it stopped
       * working. It has no Run to continue, so it is checked against the
       * Trigger itself: its owner, and the Thread it is anchored to.
       */
      readonly kind: "automation";
      readonly noticeId: string;
      readonly triggerId: TriggerId;
    };
export interface AccountInPlace {
  readonly environmentId: EnvironmentId;
  /** Null where the main computer has none. */
  readonly harnessInstanceId: HarnessInstanceId | null;
  /** It may have one still: it hasn't said which accounts it has since it connected. */
  readonly unsettled?: true;
}
export interface EnqueueThreadInputRequest {
  readonly execution?: MessageExecution;
  /**
   * The main computer's account in the place of the one `execution` names: a message can wait on
   * the person's device while the main computer changes. It counts where the task is there by now,
   * and never makes a message another one than was sent before.
   */
  readonly inItsPlace?: AccountInPlace;
  /** Nobody picked the account and model, so they are not what the person chose last. */
  readonly notPicked?: boolean;
  /** The first message of a new task, which carries its AI whether or not the person picked it. */
  readonly startsTask?: true;
  readonly validateExecution?: (
    environmentId: EnvironmentId,
    account: Pick<HarnessInstanceRecord, "driverKind" | "providedBy">,
    mode: ThreadAccessMode,
    catalog: import("@opensteer/protocol").HarnessInstanceCatalog | null,
    /**
     * It goes on with the account in the place of the one picked. Like work that moved along, it
     * may wait for the person's sign-in there: until then the account doesn't say its models, and
     * the Run's start checks them.
     */
    movedAlong?: boolean,
  ) => { modelSelection: ModelSelection; accessModes: readonly ThreadAccessMode[] };
  readonly compaction?: import("@opensteer/core").CompactionSendChoice;
  readonly maintenance?: import("@opensteer/core").RunMaintenance;
  readonly maintenanceNowMs?: number;
  readonly freshContext?: boolean;
  readonly requireUnassigned?: true;
  readonly authority?: ThreadCallerAuthority;
  readonly quotedMessageId?: MessageId;
  readonly content: readonly ContentPart[];
  readonly idempotencyKey: string;
  readonly policy: ThreadInputPolicy | "auto";
  readonly sealDecline?: (
    response: import("@opensteer/core").RequestResponse,
    binding: { requestId: import("@opensteer/core").RequestId; runId: RunId; threadId: ThreadId },
  ) => Promise<{ envelope: Buffer; keyVersion: number; requestFingerprint: string }>;
  readonly requestedBy: UserId;
  readonly source: ThreadInputSource;
  readonly threadId: ThreadId;
  readonly forwardedPlaces?: true;
  readonly expectedHarnessRevision?: number;
  /** Host-only live route check, called after durable replay and before a new claim. */
  readonly validateNewAttachmentInput?: (selection: {
    readonly driverKind: HarnessId;
    readonly environmentId: EnvironmentId;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly modelSelection: ModelSelection;
    readonly recordedCatalog: HarnessInstanceCatalog | null;
    readonly steering: boolean;
  }) => void;
}
export interface EnqueuedThreadInput {
  /** A new message can itself release a hold. Report the queue as it was at commit. */
  readonly inputQueuePaused?: boolean;
  /** The conversation gained the browser pages its sender included; absent when none. */
  readonly browserUsage?: readonly BrowserUsageCredit[];
  readonly command: CommandRow | null;
  readonly disposition: "cancelled" | "pending" | "steering" | "run-queued";

  readonly input: ThreadInput;
  readonly message: Message;
  /** The grant a restart took from the attempt it interrupts. */
  readonly revokedGrants: readonly RevokedRunGrant[];
  readonly run: Run | null;
  readonly wasDuplicate: boolean;
}
export interface SteerThreadInputRequest {
  readonly sessionId?: import("@opensteer/core").AuthSessionId;
  readonly authority?: ThreadCallerAuthority;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly expectedRunId: RunId;
  readonly requestedBy: UserId;
  readonly idempotencyKey: string;
}
export interface CancelThreadInputRequest {
  readonly sessionId?: import("@opensteer/core").AuthSessionId;
  readonly authority?: ThreadCallerAuthority;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly idempotencyKey: string;
  readonly requestedBy: UserId;
}

/**
 * Withdrawal retires only the queue entry, so the result carries the input and
 * nothing a delivery would: no command, no disposition, no Run.
 */
export interface CancelledThreadInput {
  readonly revokedGrants?: readonly RevokedRunGrant[];

  readonly input: ThreadInput;
  readonly wasDuplicate: boolean;
}
export interface MoveThreadInputRequest {
  readonly sessionId?: import("@opensteer/core").AuthSessionId;
  readonly authority?: ThreadCallerAuthority;
  /** The waiting message to stand in front of, or null for the back of the queue. */
  readonly beforeMessageId: MessageId | null;
  readonly idempotencyKey: string;
  readonly messageId: MessageId;
  readonly requestedBy: UserId;
  readonly threadId: ThreadId;
}
export interface MovedThreadInput {
  readonly revokedGrants?: readonly RevokedRunGrant[];

  readonly wasDuplicate: boolean;
}
export interface DelegateThreadRequest {
  readonly expectedHarnessRevision?: number;
  readonly callerIntent?: Pick<RunToolAdmissionInput, "requestId" | "requestFingerprint">;
  readonly accessMode: ThreadAccessMode;
  readonly createdBy: UserId;
  readonly environmentId: EnvironmentId;
  readonly folder?: string;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly idempotencyKey: string;
  readonly modelSelection: ModelSelection;
  readonly origin:
    | {
        readonly kind: "run";
        readonly parentRunId: RunId;
        readonly parentThreadId: ThreadId;
      }
    | {
        readonly kind: "trigger";
        readonly occurrenceId: TriggerOccurrenceId;
        readonly parentThreadId: ThreadId;
      }
    | {
        readonly activationId: TriggerWatchActivationId;
        readonly kind: "watch";
        readonly observationId: string;
        readonly parentThreadId: ThreadId;
        readonly revisionId: TriggerRevisionId;
        readonly triggerId: TriggerId;
      };
  readonly task: readonly ContentPart[];
  readonly threadId?: ThreadId;
  /**
   * Place the task at the top, one of the person's sidebar tasks, instead of inside the
   * delegator's; its result still returns to the delegator. A reused task inside another moves to
   * the top. Delegation from Voice is always at the top.
   */
  readonly topLevel?: boolean;
  readonly title: string;
  readonly titleSource?: ThreadTitleSource;
}
export interface DelegatedThreadResult {
  readonly browserUsage?: readonly BrowserUsageCredit[];
  readonly assignment: import("@opensteer/core").AssignmentSummary;
  readonly command: CommandRow;

  readonly input: ThreadInput;
  readonly message: Message;
  readonly run: Run;
  readonly thread: Thread;
  readonly wasDuplicate: boolean;
}
export type ThreadMutationAdmission =
  | {
      readonly kind: "agent";
      readonly request: RunToolAdmissionInput;
    }
  | {
      readonly kind: "trigger";
      readonly request: TriggerControlAdmissionInput;
    }
  | {
      readonly kind: "watch";
      readonly request: WatchControlAdmissionInput;
    };
export interface AdmittedThreadInputRequest {
  readonly admission: ThreadMutationAdmission;
  readonly input: EnqueueThreadInputRequest;
}
export interface AdmittedThreadDelegationRequest {
  readonly admission: ThreadMutationAdmission;
  readonly input: DelegateThreadRequest;
}
export interface OwnedThreadRead {
  readonly messages: readonly Message[];
  readonly thread: Thread;
}
export interface OwnerThreadPage {
  readonly threads: readonly Thread[];
  readonly window: DurableWindow;
}
interface AgentThreadListEntry {
  readonly assignmentId: AssignmentId | null;
  readonly taskStatus: AssignmentSummary["status"] | null;
  readonly doneAt: string | null;
  readonly doneBy: ThreadDoneBy | null;
  readonly lastVisitedAt: string | null;
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly accessMode: ThreadRow["accessMode"];
  readonly color: ThreadRow["color"];
  readonly createdAt: string;
  readonly folder: ThreadRow["folder"];
  readonly groupId: ThreadRow["groupId"];
  readonly icon: ThreadRow["icon"];
  readonly parentThreadId: ThreadId | null;
  readonly pendingRequests: number;
  readonly status: ThreadRow["status"];
  readonly title: string;
  readonly updatedAt: string;
  readonly newMessages?: number;
  readonly firstNewAt?: string;
  readonly questionsAnswered?: number;
  readonly questionsDismissed?: number;
}
export interface AgentThreadListPage {
  readonly threads: readonly AgentThreadListEntry[];
  readonly window: Omit<DurableWindow, "totalItems"> & { readonly totalItems?: number };
}
export type AgentThreadListScope =
  | {
      readonly kind: "lineage";
      readonly threadId: ThreadId;
    }
  | {
      readonly kind: "personal";
    }
  /** Only the tasks in one connected agent's lineage. */
  | {
      readonly kind: "connection";
      readonly connectionId: string;
    };
async function findExistingThreadCreation(
  transaction: Transaction<DatabaseSchema>,
  input: Pick<CreateThreadInput, "createdBy" | "idempotencyKey">,
  requestPayload: Readonly<Record<string, unknown>>,
): Promise<ThreadCreationResult | undefined> {
  const existingCommand = await findCommandByIdempotency(
    transaction,
    input.createdBy,
    input.idempotencyKey,
  );
  if (!existingCommand) return undefined;
  if (
    !["thread.start", "thread.create"].includes(existingCommand.type) ||
    !existingCommand.threadId ||
    !isDeepStrictEqual(existingCommand.payload, requestPayload)
  ) {
    throw idempotencyConflict(input.idempotencyKey);
  }
  const existingThread = await transaction
    .selectFrom("threads")
    .selectAll()
    .select([
      threadPendingRequestsSelection,
      threadVisitSelection,
      threadProviderSessionSelection,
      threadContinuationIdentitySelection,
    ])
    .where("id", "=", existingCommand.threadId)
    .executeTakeFirstOrThrow();
  return {
    asOfSequence: await threadMutationHead(transaction, existingThread.id),
    thread: threadFromRow(existingThread),
    wasDuplicate: true,
  };
}
function canonicalCreateThreadInput(input: CreateThreadInput): Readonly<Record<string, unknown>> {
  // The idempotency payload is the request as the caller made it. A selection's
  // `nativeModelId` is neither: the Host reads it off the live catalog, so a
  // retry after that catalog changed would read as a different request and be
  // refused instead of returning the Thread the first call created.
  const { nativeModelId: _nativeModelId, ...modelSelection } = input.modelSelection;
  return {
    ...(input.expectedHarnessRevision === undefined
      ? {}
      : {
          expectedHarnessRevision: input.expectedHarnessRevision,
        }),
    ...(input.icon
      ? {
          icon: input.icon,
        }
      : {}),
    accessMode: input.accessMode ?? DEFAULT_THREAD_ACCESS_MODE,
    createdBy: input.createdBy,
    environmentId: input.environmentId,
    ...(input.folder ? { folder: input.folder } : {}),
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.chat ? { chat: true } : {}),
    harnessInstanceId: input.harnessInstanceId,
    ...(input.generateTitle
      ? {
          generateTitle: true,
        }
      : {}),
    modelSelection,
    ...(input.id
      ? {
          id: input.id,
        }
      : {}),
    idempotencyKey: input.idempotencyKey,
    ...(input.parentThreadId
      ? {
          parentThreadId: input.parentThreadId,
        }
      : {}),
    title: input.title,
    purpose: input.purpose ?? "task",
  };
}
async function resolveCreateThreadAccessMode(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  input: CreateThreadInput,
): Promise<ThreadAccessMode> {
  if (input.accessMode) return ThreadAccessModeSchema.parse(input.accessMode);
  if (!input.parentThreadId) return DEFAULT_THREAD_ACCESS_MODE;
  const parent = await database
    .selectFrom("threads")
    .select("accessMode")
    .where("id", "=", input.parentThreadId)
    .executeTakeFirst();
  return parent?.accessMode ?? DEFAULT_THREAD_ACCESS_MODE;
}
function assertThreadMutationAdmission(
  admission: ThreadMutationAdmission,
  action: "thread.delegate" | "thread.message",
  input: DelegateThreadRequest | EnqueueThreadInputRequest,
): void {
  if (admission.request.action !== action) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Control admission action mismatch",
    });
  }
  const message = "content" in input;
  if (admission.kind === "agent") {
    const sourceMatches = message
      ? input.source.kind === "agent" && input.source.runId === admission.request.runId
      : input.origin.kind === "run" &&
        input.origin.parentRunId === admission.request.runId &&
        input.origin.parentThreadId === admission.request.sourceThreadId;
    const userMatches =
      (message ? input.requestedBy : input.createdBy) === admission.request.requestedBy;
    if (!sourceMatches || !userMatches) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Agent mutation does not match its admitted Run capability",
      });
    }
    return;
  }
  if (admission.kind === "trigger") {
    const sourceMatches = message
      ? input.source.kind === "trigger" &&
        input.source.occurrenceId === admission.request.occurrenceId
      : input.origin.kind === "trigger" &&
        input.origin.occurrenceId === admission.request.occurrenceId &&
        input.origin.parentThreadId === admission.request.threadId;
    const userMatches =
      (message ? input.requestedBy : input.createdBy) === admission.request.requestedBy;
    if (!sourceMatches || !userMatches) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Trigger mutation does not match its admitted Occurrence capability",
      });
    }
    return;
  }
  const sourceMatches = message
    ? input.source.kind === "watch" && input.source.activationId === admission.request.activationId
    : input.origin.kind === "watch" &&
      input.origin.activationId === admission.request.activationId &&
      input.origin.parentThreadId === admission.request.anchorThreadId;
  const userMatches =
    (message ? input.requestedBy : input.createdBy) === admission.request.createdBy;
  if (!sourceMatches || !userMatches) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Watch mutation does not match its admitted activation capability",
    });
  }
}
export async function listThreadsForOwner(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  limit = 10_000,
  options?: {
    readonly authority?: Extract<ThreadCallerAuthority, { kind: "connection" }>;
    readonly openOnly?: true;
    readonly query?: string;
    readonly folder?: string;
    readonly groupId?: TaskGroupId;
  },
): Promise<readonly Thread[]> {
  const read = async (db: Kysely<DatabaseSchema>) => {
    await requirePersonalOwner(db, ownerId);
    const scope = options?.authority && (await connectionTaskReadScope(db, options.authority));
    let query = db
      .selectFrom("threads")
      .selectAll("threads")
      .select([
        options?.authority ? sql<number>`0`.as("pendingRequests") : threadPendingRequestsSelection,
        threadVisitSelection,
        threadProviderSessionSelection,
        threadContinuationIdentitySelection,
      ])
      .orderBy("threads.updatedAt", "desc")
      .limit(boundedLimit(limit, 10_000));
    if (options?.authority) {
      query = query
        .where("threads.createdBy", "=", ownerId)
        .where(sidebarTaskSql())
        .where("threads.removedAt", "is", null);
      if (scope === "selected")
        query = query.where("threads.originConnectionId", "=", options.authority.connectionId);
      if (options.openOnly) query = query.where("threads.doneAt", "is", null);
      if (options.folder) query = query.where("threads.folder", "=", options.folder);
      if (options.groupId) query = query.where("threads.groupId", "=", options.groupId);
      if (options.query?.trim())
        query = query.where(
          "threads.title",
          "ilike",
          `%${options.query.trim().replace(/[\\%_]/gu, "\\$&")}%`,
        );
    }
    return threadsFromRows(await query.execute());
  };
  return options?.authority ? withPersonalReadTransaction(database, read) : read(database);
}
export async function ownerThreadPageForOwner(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly before?: string;
    readonly maxBytes?: number;
    readonly maxItems?: number;
    readonly ownerId: UserId;
  },
): Promise<OwnerThreadPage> {
  const maxItems = boundedWindowLimit(input.maxItems, 100);
  const maxBytes = boundedWindowBytes(input.maxBytes, 192 * 1_024);
  const anchor = input.before
    ? decodeWindowCursor(input.before, "owner-thread", input.ownerId)
    : null;
  return withPersonalReadTransaction(
    database,
    async (transaction) => {
      await requirePersonalOwner(transaction, input.ownerId);
      let query = transaction
        .selectFrom("threads")
        .selectAll("threads")
        .select([
          threadPendingRequestsSelection,
          threadVisitSelection,
          threadProviderSessionSelection,
          threadContinuationIdentitySelection,
        ]);
      if (anchor) {
        query = query.where((expressions) =>
          expressions.or([
            expressions("threads.updatedAt", "<", anchor.timestamp),
            expressions.and([
              expressions("threads.updatedAt", "=", anchor.timestamp),
              expressions("threads.id", "<", ThreadIdSchema.parse(anchor.id)),
            ]),
          ]),
        );
      }
      const [rows, countRow] = await Promise.all([
        query
          .orderBy("threads.updatedAt", "desc")
          .orderBy("threads.id", "desc")
          .limit(maxItems + 1)
          .execute(),
        transaction
          .selectFrom("threads")
          .select(({ fn }) => fn.countAll<string>().as("count"))
          .executeTakeFirstOrThrow(),
      ]);
      const window = boundedSerializedPrefix(
        threadsFromRows(rows.slice(0, maxItems)),
        maxItems,
        maxBytes,
      );
      const hasMore = rows.length > window.items.length;
      const oldest = window.items.at(-1);
      return {
        threads: window.items,
        window: {
          byteCount: window.byteCount,
          hasMore,
          itemCount: window.items.length,
          nextBefore:
            hasMore && oldest
              ? encodeWindowCursor("owner-thread", input.ownerId, oldest.updatedAt, oldest.id)
              : null,
          totalItems: safeCount(countRow.count),
        },
      };
    },
    "repeatable read",
  );
}
export async function getAssignment(
  database: Kysely<DatabaseSchema>,
  id: AssignmentId,
): Promise<AssignmentView | null> {
  const row = await database
    .selectFrom("delegations")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  return row ? assignmentFromRow(row) : null;
}
export async function getAssignmentForOwner(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly assignmentId: AssignmentId;
    readonly ownerId: UserId;
    readonly connectionAuthority?: Extract<ThreadCallerAuthority, { kind: "connection" }>;
  },
): Promise<(AssignmentView & { readonly pendingRequests?: number }) | null> {
  return withPersonalReadTransaction(
    database,
    async (transaction) => {
      await requirePersonalOwner(transaction, input.ownerId);
      // This reads the delegation itself. Access to the connection's own Requests alone
      // cannot authorize either end of the task after its grant changes.
      const authority = input.connectionAuthority;
      const scope = authority && (await connectionTaskReadScope(transaction, authority));
      const visibleRequests = authority
        ? await connectionRequests(transaction, authority, { ownerVerified: true, scope: scope! })
        : undefined;
      const row = await transaction
        .selectFrom("delegations")
        .innerJoin("threads as workerThread", "workerThread.id", "delegations.childThreadId")
        .selectAll("delegations")
        .$if(visibleRequests !== undefined, (query) =>
          query.select(
            sql<number>`(
              select count(*)::int from (${visibleRequests!}) as visible_requests
              where visible_requests.originating_thread_id = ${sql.ref("workerThread.id")}
                and visible_requests.status = 'pending'
            )`.as("pendingRequests"),
          ),
        )
        .$if(scope === "selected", (query) =>
          query.where("workerThread.originConnectionId", "=", authority!.connectionId),
        )
        .where("delegations.id", "=", input.assignmentId)
        .executeTakeFirst();
      if (!row) return null;
      const parent = await transaction
        .selectFrom("threads")
        .select("threads.id")
        .$if(scope === "selected", (query) =>
          query.where("threads.originConnectionId", "=", authority!.connectionId),
        )
        .where("threads.id", "=", row.parentThreadId)
        .executeTakeFirst();
      if (!parent) return null;
      return {
        ...assignmentFromRow(row),
        ...(visibleRequests !== undefined
          ? { pendingRequests: Number((row as { pendingRequests?: number }).pendingRequests ?? 0) }
          : {}),
      };
    },
    "repeatable read",
  );
}
export async function listThreadAssignmentsForOwner(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly before?: string;
    readonly maxBytes?: number;
    readonly maxItems?: number;
    readonly open?: boolean;
    readonly ownerId: UserId;
    readonly threadId: ThreadId;
  },
): Promise<{
  readonly assignments: readonly AssignmentSummary[];
  readonly window: DurableWindow;
} | null> {
  const maxItems = boundedWindowLimit(input.maxItems, 100);
  const maxBytes = boundedWindowBytes(input.maxBytes, 256 * 1_024);
  const anchor = input.before
    ? decodeWindowCursor(input.before, "assignment", input.threadId)
    : null;
  return withPersonalReadTransaction(
    database,
    async (transaction) => {
      await requirePersonalOwner(transaction, input.ownerId);
      const thread = await transaction
        .selectFrom("threads")
        .select("threads.id")
        .where("threads.id", "=", input.threadId)
        .executeTakeFirst();
      if (!thread) return null;
      const anchorId = anchor ? AssignmentIdSchema.parse(anchor.id) : null;
      const selectBranch = (
        qb: Pick<typeof transaction, "selectFrom">,
        side: "parent" | "child",
      ) => {
        let query = qb
          .selectFrom("delegations")
          .selectAll("delegations")
          .where(
            side === "parent" ? "delegations.parentThreadId" : "delegations.childThreadId",
            "=",
            input.threadId,
          );
        if (side === "child") {
          query = query.where("delegations.parentThreadId", "<>", input.threadId);
        }
        if (input.open) {
          query = query.where("delegations.status", "=", "open");
        }
        if (anchor && anchorId) {
          query = query.where(
            sql<boolean>`(delegations.created_at, delegations.id) < (${anchor.timestamp}, ${anchorId})`,
          );
        }
        return query
          .orderBy("delegations.createdAt", "desc")
          .orderBy("delegations.id", "desc")
          .limit(maxItems + 1);
      };
      const rows = await transaction
        .with("parentRows", (qb) => selectBranch(qb, "parent"))
        .with("childRows", (qb) => selectBranch(qb, "child"))
        .selectFrom((eb) =>
          eb
            .selectFrom("parentRows")
            .selectAll()
            .unionAll(eb.selectFrom("childRows").selectAll())
            .as("combined"),
        )
        .selectAll()
        .orderBy("combined.createdAt", "desc")
        .orderBy("combined.id", "desc")
        .limit(maxItems + 1)
        .execute();
      const candidates = await assignmentSummariesInTransaction(
        transaction,
        rows.slice(0, maxItems),
      );
      const window = boundedSerializedPrefix(candidates, maxItems, maxBytes);
      if (rows.length > 0 && window.items.length === 0) {
        throw new OpensteerError({
          code: "bad_request",
          message: "Assignment page byte limit cannot hold one summary",
        });
      }
      const hasMore = rows.length > window.items.length;
      const oldest = window.items.at(-1);
      let totalItems = window.items.length;
      if (anchor || hasMore) {
        const countBranch = (side: "parent" | "child") => {
          let query = transaction
            .selectFrom("delegations")
            .select(({ fn }) => fn.countAll<string>().as("count"))
            .where(
              side === "parent" ? "delegations.parentThreadId" : "delegations.childThreadId",
              "=",
              input.threadId,
            );
          if (side === "child") {
            query = query.where("delegations.parentThreadId", "<>", input.threadId);
          }
          if (input.open) {
            query = query.where("delegations.status", "=", "open");
          }
          return query.executeTakeFirstOrThrow();
        };
        const [parentCount, childCount] = await Promise.all([
          countBranch("parent"),
          countBranch("child"),
        ]);
        totalItems = safeCount(parentCount.count) + safeCount(childCount.count);
      }
      return {
        assignments: window.items,
        window: {
          byteCount: window.byteCount,
          hasMore,
          itemCount: window.items.length,
          nextBefore:
            hasMore && oldest
              ? encodeWindowCursor("assignment", input.threadId, oldest.createdAt, oldest.id)
              : null,
          totalItems,
        },
      };
    },
    "repeatable read",
  );
}
export async function agentThreadPageForOwner(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly before?: string;
    readonly maxBytes?: number;
    readonly maxItems?: number;
    readonly ownerId: UserId;
    readonly query?: string;
    readonly folder?: string;
    readonly groupId?: TaskGroupId;
    readonly listedOnly?: boolean;
    readonly scope: AgentThreadListScope;
    readonly scopeId: string;
    readonly parentThreadId?: ThreadId;
    readonly changedSince?: Date;
    readonly done?: boolean;
    readonly hasPendingRequests?: boolean;
    /** The agent's tool only returns a cursor, never a count. */
    readonly omitTotal?: boolean;
    readonly omitPendingRequests?: boolean;
    readonly connectionAuthority?: Extract<ThreadCallerAuthority, { kind: "connection" }>;
  },
): Promise<AgentThreadListPage> {
  const maxItems = boundedWindowLimit(input.maxItems, 50);
  const maxBytes = boundedWindowBytes(input.maxBytes, 192 * 1_024);
  const since = input.changedSince ?? null;
  // A changed page orders by recent activity, so its cursor is bound to that order and that time.
  const cursorKind = since ? "agent-thread-changed" : "agent-thread";
  const filterKey = `${input.done === undefined ? "" : `:done=${input.done}`}${input.hasPendingRequests === undefined ? "" : `:pending=${input.hasPendingRequests}`}${input.folder ? `:folder=${JSON.stringify(input.folder)}` : ""}${input.groupId ? `:group=${input.groupId}` : ""}`;
  const cursorScope = since
    ? `${input.scopeId}${filterKey}@${since.toISOString()}`
    : `${input.scopeId}${filterKey}`;
  const anchor = input.before ? decodeWindowCursor(input.before, cursorKind, cursorScope) : null;
  const search = input.query?.trim() || null;
  const pattern = search === null ? null : `%${escapeLikePattern(search)}%`;
  const scope = input.scope;
  return withPersonalReadTransaction(
    database,
    async (transaction) => {
      await requirePersonalOwner(transaction, input.ownerId);
      const visibleRequests =
        input.connectionAuthority &&
        (since !== null || input.hasPendingRequests !== undefined || !input.omitPendingRequests)
          ? await connectionRequests(transaction, input.connectionAuthority, {
              ownerVerified: true,
            })
          : undefined;
      const lineageRootThreadId =
        scope.kind === "lineage"
          ? (
              await transaction
                .selectFrom("threads")
                .select("lineageRootThreadId")
                .where("id", "=", scope.threadId)
                .executeTakeFirstOrThrow()
            ).lineageRootThreadId
          : null;
      let base = transaction
        .selectFrom("threads")
        .where("threads.removedAt", "is", null)
        .$if(input.listedOnly === true, (part) => part.where(sidebarTaskSql()))
        .$if(input.folder !== undefined, (q) => q.where("threads.folder", "=", input.folder!))
        .$if(input.groupId !== undefined, (q) => q.where("threads.groupId", "=", input.groupId!))
        .$if(since !== null, (query) =>
          query.innerJoin(
            changedTasksSubquery(
              transaction,
              since!,
              visibleRequests ? { visibleRequests } : {},
            ).as("changed"),
            (join) => join.onRef("changed.threadId", "=", "threads.id"),
          ),
        );
      if (input.parentThreadId) {
        base = base.where((eb) =>
          eb.or([
            eb("threads.parentThreadId", "=", input.parentThreadId!),
            eb.exists(
              eb
                .selectFrom("delegations")
                .select("id")
                .whereRef("delegations.childThreadId", "=", "threads.id")
                .where("delegations.parentThreadId", "=", input.parentThreadId!),
            ),
          ]),
        );
      }
      if (scope.kind === "lineage") {
        base = base.where("threads.lineageRootThreadId", "=", lineageRootThreadId!);
      }
      if (scope.kind === "connection") {
        base = base.where("threads.originConnectionId", "=", scope.connectionId);
      }
      if (input.done !== undefined) {
        base = input.done
          ? base.where("threads.doneAt", "is not", null)
          : base.where("threads.doneAt", "is", null);
      }
      if (input.hasPendingRequests !== undefined) {
        if (visibleRequests) {
          base = base.where((eb) => {
            const pendingExists = eb.exists(
              eb
                .selectFrom(visibleRequests.as("visible_requests"))
                .select("visible_requests.id")
                .whereRef("visible_requests.originatingThreadId", "=", "threads.id")
                .where("visible_requests.status", "=", "pending"),
            );
            return input.hasPendingRequests ? pendingExists : eb.not(pendingExists);
          });
        } else {
          const pendingExists = sql<boolean>`exists (
          select 1 from requests
          where requests.originating_thread_id = threads.id
            and requests.status = 'pending'
        )`;
          base = base.where(
            input.hasPendingRequests ? pendingExists : sql<boolean>`not ${pendingExists}`,
          );
        }
      }
      if (pattern && search) {
        // Notes and messages shorten a task's ID to its beginning.
        const byId = /^thr_[0-9a-f][0-9a-f-]{5,}$/iu.test(search)
          ? sql<boolean>`threads.id like ${`${search.toLowerCase()}%`}`
          : sql<boolean>`false`;
        base = base.where(
          sql<boolean>`(${byId} or threads.title ilike ${pattern} escape '\\' or exists (
            select 1 from messages
            where messages.thread_id = threads.id
              and messages.published
              and messages.kind <> 'continuation'
              and ${keptMessageSql()}
              and ${messageMatches(database, search)}
          ))`,
        );
      }
      let page = base;
      if (anchor && since) {
        page = page.where(
          sql<boolean>`(changed.last_new_at, threads.id) < (${anchor.timestamp}, ${ThreadIdSchema.parse(anchor.id)})`,
        );
      } else if (anchor) {
        page = page.where((expressions) =>
          expressions.or([
            expressions("threads.updatedAt", "<", anchor.timestamp),
            expressions.and([
              expressions("threads.updatedAt", "=", anchor.timestamp),
              expressions("threads.id", "<", ThreadIdSchema.parse(anchor.id)),
            ]),
          ]),
        );
      }
      const [rows, countRow] = await Promise.all([
        page
          // This value affects neither the order nor the page boundary. As a scalar projection,
          // PostgreSQL reads it only for the result rows and the one lookahead.
          .select((eb) => {
            let assignment = eb
              .selectFrom("delegations as d")
              .innerJoin("threads as parent", "parent.id", "d.parentThreadId")
              .select(
                sql<{ id: AssignmentId; status: AssignmentSummary["status"] }>`
                json_build_object('id', d.id, 'status', d.status)
              `.as("value"),
              )
              .whereRef("d.childThreadId", "=", "threads.id");
            if (input.parentThreadId)
              assignment = assignment.where("d.parentThreadId", "=", input.parentThreadId);
            return assignment
              .orderBy(sql`(d.status = 'open')`, "desc")
              .orderBy("d.createdAt", "desc")
              .orderBy("d.id", "desc")
              .limit(1)
              .as("assignment");
          })
          .select([
            "threads.environmentId",
            "threads.id",
            "threads.accessMode",
            "threads.color",
            "threads.createdAt",
            "threads.folder",
            "threads.groupId",
            "threads.icon",
            "threads.status",
            "threads.title",
            "threads.doneAt",
            "threads.doneBy",
            "threads.updatedAt",
          ])
          .select((eb) =>
            eb
              .selectFrom("threads as visibleParent")
              .select("visibleParent.id")
              .whereRef("visibleParent.id", "=", "threads.parentThreadId")
              .as("parentThreadId"),
          )
          .$if(visibleRequests !== undefined && !input.omitPendingRequests, (query) =>
            query.select((eb) =>
              eb
                .selectFrom(visibleRequests!.as("visible_requests"))
                .select(sql<number>`count(*)::int`.as("count"))
                .whereRef("visible_requests.originatingThreadId", "=", "threads.id")
                .where("visible_requests.status", "=", "pending")
                .as("pendingRequests"),
            ),
          )
          .$if(visibleRequests === undefined && !input.omitPendingRequests, (query) =>
            query.select(threadPendingRequestsSelection),
          )
          .select([
            threadVisitSelection,
            threadProviderSessionSelection,
            threadContinuationIdentitySelection,
          ])
          .$if(since !== null, (query) =>
            query.select([
              sql<string>`changed.new_messages`.as("newMessages"),
              sql<Date | null>`changed.first_new_at`.as("firstNewAt"),
              sql<string>`changed.questions_answered`.as("questionsAnswered"),
              sql<string>`changed.questions_dismissed`.as("questionsDismissed"),
              sql<Date>`changed.last_new_at`.as("lastNewAt"),
            ]),
          )
          .orderBy(since ? sql`changed.last_new_at` : sql.ref("threads.updatedAt"), "desc")
          .orderBy("threads.id", "desc")
          .limit(maxItems + 1)
          .execute(),
        input.omitTotal
          ? undefined
          : base.select(({ fn }) => fn.countAll<string>().as("count")).executeTakeFirstOrThrow(),
      ]);
      const window = boundedSerializedPrefix(
        rows
          .slice(0, maxItems)
          .map(
            ({
              assignment,
              newMessages,
              firstNewAt,
              questionsAnswered,
              questionsDismissed,
              lastNewAt: _,
              lastVisitedAt,
              ...row
            }) => {
              const messageCount = newMessages === undefined ? 0 : Number(newMessages);
              const answeredCount = questionsAnswered === undefined ? 0 : Number(questionsAnswered);
              const dismissedCount =
                questionsDismissed === undefined ? 0 : Number(questionsDismissed);
              return {
                assignmentId: assignment?.id ?? null,
                taskStatus: assignment?.status ?? null,
                ...row,
                pendingRequests: row.pendingRequests ?? 0,
                createdAt: row.createdAt.toISOString(),
                updatedAt: row.updatedAt.toISOString(),
                doneAt: row.doneAt?.toISOString() ?? null,
                doneBy: row.doneBy ?? null,
                lastVisitedAt: lastVisitedAt ? lastVisitedAt.toISOString() : null,
                ...(messageCount > 0 && firstNewAt
                  ? { newMessages: messageCount, firstNewAt: firstNewAt.toISOString() }
                  : {}),
                ...(answeredCount > 0 ? { questionsAnswered: answeredCount } : {}),
                ...(dismissedCount > 0 ? { questionsDismissed: dismissedCount } : {}),
              };
            },
          ),
        maxItems,
        maxBytes,
      );
      const hasMore = rows.length > window.items.length;
      const oldest = window.items.at(-1);
      const oldestOrder = since
        ? rows[window.items.length - 1]?.lastNewAt?.toISOString()
        : oldest?.updatedAt;
      return {
        threads: window.items,
        window: {
          byteCount: window.byteCount,
          hasMore,
          itemCount: window.items.length,
          nextBefore:
            hasMore && oldest && oldestOrder
              ? encodeWindowCursor(cursorKind, cursorScope, oldestOrder, oldest.id)
              : null,
          ...(countRow ? { totalItems: safeCount(countRow.count) } : {}),
        },
      };
    },
    "repeatable read",
  );
}
/** A task as the person reads it. */
export function getThreadForOwner(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
  ownerId: UserId,
  lineageConnectionId?: string,
  connectionAuthority?: Extract<ThreadCallerAuthority, { kind: "connection" }>,
): Promise<Thread | null> {
  return readTask(database, threadId, ownerId, {
    ...(lineageConnectionId === undefined ? {} : { lineageConnectionId }),
    ...(connectionAuthority === undefined ? {} : { connectionAuthority }),
  });
}
/** A task its reader may see; one it may not is null, exactly as a task that does not exist. */
export async function readTask(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
  ownerId: UserId,
  options: {
    readonly lineageConnectionId?: string;
    /**
     * Only a task this connection's lineage may change: its own, or the person's. With Everything a
     * connection reads every task but changes only those, so a change reads any other as missing.
     */
    readonly writableBy?: string;
    readonly connectionAuthority?: Extract<ThreadCallerAuthority, { kind: "connection" }>;
  } = {},
): Promise<Thread | null> {
  const { writableBy, connectionAuthority } = options;
  return withPersonalReadTransaction(database, async (tx) => {
    await requirePersonalOwner(tx, ownerId);
    const scope = connectionAuthority && (await connectionTaskReadScope(tx, connectionAuthority));
    const lineageConnectionId =
      scope === "selected" ? connectionAuthority!.connectionId : options.lineageConnectionId;
    const visibleRequests = connectionAuthority
      ? await connectionRequests(tx, connectionAuthority, { ownerVerified: true, scope: scope! })
      : undefined;
    const row = await tx
      .selectFrom("threads")
      .selectAll("threads")
      .select([
        visibleRequests
          ? sql<number>`(
              select count(*)::int from (${visibleRequests}) as visible_requests
              where visible_requests.originating_thread_id = threads.id
                and visible_requests.status = 'pending'
            )`.as("pendingRequests")
          : threadPendingRequestsSelection,
        threadVisitSelection,
        threadProviderSessionSelection,
        threadContextSnapshotSelection,
        threadContinuationIdentitySelection,
        threadStartedByOtherSelection,
      ])
      .where("threads.id", "=", threadId)
      .where("threads.createdBy", "=", ownerId)
      .where("threads.removedAt", "is", null)
      .$if(lineageConnectionId !== undefined, (query) =>
        query.where("threads.originConnectionId", "=", lineageConnectionId!),
      )
      .$if(writableBy !== undefined, (query) =>
        query.where((eb) =>
          eb.or([
            eb("threads.originConnectionId", "=", writableBy!),
            eb("threads.originConnectionId", "is", null),
          ]),
        ),
      )
      .executeTakeFirst();
    return row ? { ...threadFromRow(row), returnHint: await threadReturnHint(tx, row) } : null;
  });
}
export function admitRunToolCall(
  database: Kysely<DatabaseSchema>,
  input: RunToolAdmissionInput,
  executionNow: () => number = Date.now,
): Promise<RunToolAdmissionResult> {
  return persistRunToolAdmission(database, input, executionNow);
}
export function admitTriggerControlRequest(
  database: Kysely<DatabaseSchema>,
  input: TriggerControlAdmissionInput,
): Promise<TriggerControlAdmissionResult> {
  return persistTriggerControlAdmission(database, input);
}
export async function readThreadForOwner(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
  ownerId: UserId,
  maxMessages = 100,
): Promise<OwnedThreadRead | null> {
  const limit = boundedLimit(maxMessages, 200);
  return withPersonalReadTransaction(
    database,
    async (transaction) => {
      await requirePersonalOwner(transaction, ownerId);
      const threadRow = await transaction
        .selectFrom("threads")
        .selectAll("threads")
        .select([
          threadPendingRequestsSelection,
          threadVisitSelection,
          threadProviderSessionSelection,
          threadContextSnapshotSelection,
          threadContinuationIdentitySelection,
          threadStartedByOtherSelection,
        ])
        .where("threads.id", "=", threadId)
        .where("threads.removedAt", "is", null)
        .executeTakeFirst();
      if (!threadRow) return null;
      const messageRows = await transaction
        .selectFrom("messages")
        .selectAll()
        .where("threadId", "=", threadId)
        .where("published", "=", true)
        .orderBy("sequence", "desc")
        .limit(limit)
        .execute();
      return {
        messages: messagesFromRows(messageRows.reverse()),
        thread: {
          ...threadFromRow(threadRow),
          returnHint: await threadReturnHint(transaction, threadRow),
        },
      };
    },
    "repeatable read",
  );
}
export async function startThread(
  database: Kysely<DatabaseSchema>,
  request: {
    readonly createdBy: UserId;
    readonly idempotencyKey: string;
    readonly authority?: ThreadCallerAuthority;
    readonly creation?: CreateThreadInput;
    readonly validatePages?: (
      transaction: Transaction<DatabaseSchema>,
      threadId: ThreadId,
    ) => Promise<void>;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly message: Omit<
      EnqueueThreadInputRequest,
      "threadId" | "idempotencyKey" | "policy" | "requestedBy"
    >;
  },
) {
  return commitPersonalMutation(database, async (tx) => {
    await lockCommandIdempotency(tx, request.createdBy, request.idempotencyKey);
    if (request.message.source.kind === "human")
      await tx
        .selectFrom("personalSettings")
        .select("ownerId")
        .where("ownerId", "=", request.createdBy)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
    return withThreadCallerTransaction(tx, request, async (transaction) => {
      const existing = await findExistingThreadCreation(transaction, request, request.payload);
      if (!existing && !request.creation) throw idempotencyConflict(request.idempotencyKey);
      // Enqueue locks the occurrence again. Take it before creation locks the environment.
      if (!existing && request.message.source.kind === "trigger")
        await transaction
          .selectFrom("triggerOccurrences")
          .select("id")
          .where("id", "=", request.message.source.occurrenceId)
          .forNoKeyUpdate()
          .executeTakeFirst();
      const created =
        existing ??
        (await createThreadInTransaction(transaction, request.creation!, null, request.payload));
      // Browser admission needs the new task's authority, visible only inside this transaction.
      if (!existing) await request.validatePages?.(transaction, created.thread.id);
      const sent = await enqueueThreadInputInTransaction(transaction, {
        ...request.message,
        ...(request.authority ? { authority: request.authority } : {}),
        startsTask: true,
        threadId: created.thread.id,
        requestedBy: request.createdBy,
        idempotencyKey: request.idempotencyKey,
        policy: "queue",
      });
      if (
        !sent.wasDuplicate &&
        request.message.source.kind === "human" &&
        !request.message.execution &&
        !request.message.notPicked
      )
        await rememberExecutionChoice(transaction, request.createdBy, {
          selection: {
            environmentId: created.thread.environmentId,
            harnessInstanceId: created.thread.harnessInstanceId,
            modelSelection: created.thread.modelSelection,
          },
        });
      if (sent.wasDuplicate !== created.wasDuplicate)
        throw idempotencyConflict(request.idempotencyKey);
      const current = await findExistingThreadCreation(transaction, request, request.payload);
      return { ...sent, thread: current!.thread, asOfSequence: current!.asOfSequence };
    });
  });
}
export async function createThread(
  database: Kysely<DatabaseSchema>,
  input: CreateThreadInput,
): Promise<ThreadCreationResult> {
  return commitPersonalMutation(database, (tx) =>
    withThreadCallerTransaction(tx, input, (tx) => createThreadInTransaction(tx, input)),
  );
}
export async function createThreadInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: CreateThreadInput & { readonly automationStarter?: string | null },
  replaceVoiceThreadId: ThreadId | null = null,
  startPayload?: Readonly<Record<string, unknown>>,
): Promise<ThreadCreationResult> {
  await requirePersonalOwner(transaction, input.createdBy);
  await lockCommandIdempotency(transaction, input.createdBy, input.idempotencyKey);
  // The Voice task's slot is claimed before the environment it will run in is locked.
  if (input.purpose === "voice")
    await transaction
      .selectFrom("personalSettings")
      .select("singletonKey")
      .where("singletonKey", "=", "personal")
      .forNoKeyUpdate()
      .execute();
  const normalizedFolder =
    input.folder !== undefined ? normalizeThreadFolder(input.folder) : undefined;
  if (input.folder !== undefined && !normalizedFolder) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Folder must be a valid relative subfolder or absolute path",
    });
  }
  const { folder: _rawFolder, ...restInput } = input;
  const resolvedInput = {
    ...restInput,
    ...(normalizedFolder ? { folder: normalizedFolder } : {}),
    accessMode: await resolveCreateThreadAccessMode(transaction, input),
  };
  const requestPayload = startPayload ?? canonicalCreateThreadInput(resolvedInput);
  const existing = await findExistingThreadCreation(transaction, resolvedInput, requestPayload);
  if (existing) return existing;
  const id = input.id ?? createId("thread");
  const insertThread = await prepareThreadInsertion(
    transaction,
    {
      createdBy: input.createdBy,
      environmentId: input.environmentId,
      harnessInstanceId: input.harnessInstanceId,
    },
    input.expectedHarnessRevision,
  );
  const parent = input.parentThreadId
    ? await transaction
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", input.parentThreadId)
        .executeTakeFirstOrThrow()
    : null;
  if (input.authority && companyOf(transaction).current) {
    // Work starts it for its own chat, and a connected agent under the task it names.
    const itsOwn = callerThreadId(input.authority);
    const chat = itsOwn
      ? await transaction
          .selectFrom("threads")
          .select("harnessInstanceId")
          .where("id", "=", itsOwn)
          .executeTakeFirst()
      : parent;
    if (chat) await assertAccountOwnerStays(transaction, chat, input.harnessInstanceId);
  }
  const actorPrincipalId = await principalIdForUser(transaction, input.createdBy);
  const purpose = input.purpose ?? "task";
  if (input.chat && (purpose !== "task" || input.parentThreadId)) throw notAListedTask();
  if (input.groupId) {
    if (purpose !== "task" || input.parentThreadId) throw notAListedTask();
    await requireTaskGroup(transaction, input.createdBy, input.groupId);
  }
  // An automation's own task belongs to its creator, even on another starter's task.
  const originConnectionId =
    input.automationStarter !== undefined
      ? input.automationStarter
      : ((input.authority ? await threadCallerLineageId(transaction, input.authority) : null) ??
        parent?.originConnectionId ??
        null);
  const thread = await insertThread({
    ...(originConnectionId ? { originConnectionId } : {}),
    accessMode: resolvedInput.accessMode,
    createdByPrincipalId: actorPrincipalId,
    id,
    lineageRootThreadId: parent?.lineageRootThreadId ?? id,
    modelSelection: jsonValue(ModelSelectionSchema.parse(input.modelSelection)),
    parentThreadId: input.parentThreadId ?? null,
    purpose,
    status: "idle",
    // A title may come from a chat's message: it enters clean, as every name from outside.
    title: outsideName(input.title, 240) || "Task",
    titleSource: input.generateTitle ? "provisional" : "chosen",
    icon: input.icon ?? null,
    // A chat shows the initial of its name until someone picks a symbol for it.
    iconSource: input.icon || input.chat ? "chosen" : "provisional",
    ...(resolvedInput.folder ? { folder: resolvedInput.folder } : {}),
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.chat ? { chat: true } : {}),
  });
  // Work in a lineage without the person's personal context never has a personal session.
  await createProviderSession(transaction, {
    threadId: thread.id,
    harnessInstanceId: thread.harnessInstanceId,
    personalContext: await lineagePersonalContext(transaction, originConnectionId),
    personLineage: originConnectionId === null,
  });
  if (purpose === "voice")
    await commitPersonalMutation(transaction, async (tx, mutation) => {
      const updated = await tx
        .updateTable("personalSettings")
        .set({ voiceThreadId: thread.id })
        .where("singletonKey", "=", "personal")
        .where("voiceThreadId", replaceVoiceThreadId ? "=" : "is", replaceVoiceThreadId)
        .executeTakeFirstOrThrow();
      if (!updated.numUpdatedRows)
        throw new OpensteerError({
          code: "conflict",
          reason: "voice-configuration-unavailable",
          message: "Voice history changed. Open it again.",
        });
      mutation.bumpResource("settings");
    });
  await transaction
    .insertInto("commands")
    .values({
      actorPrincipalId,
      authoritySource: jsonValue(
        callerAuthoritySource(
          input.authority?.kind === "connection" ? input.authority : undefined,
          input.createdBy,
        ),
      ),
      dispatcherId: null,
      environmentId: input.environmentId,
      id: createId("command"),
      idempotencyKey: input.idempotencyKey,
      lastError: null,
      payload: requestPayload,
      requestedBy: input.createdBy,
      runId: null,
      status: "succeeded",
      threadId: id,
      type: "thread.start",
    })
    .executeTakeFirstOrThrow();
  const selected = await transaction
    .selectFrom("providerSessions")
    .select("id")
    .where("threadId", "=", thread.id)
    .where("active", "=", true)
    .executeTakeFirstOrThrow();
  const parsedThread = threadFromRow({
    ...thread,
    continuationIdentity: null,
    providerSessionId: selected.id,
    pendingRequests: thread.pendingRequestCount,
  });
  await publishThreadSummary(transaction, id);
  return {
    asOfSequence: await threadMutationHead(transaction, parsedThread.id),
    thread: parsedThread,
    wasDuplicate: false,
  };
}
export async function findDelegatedThreadByIdempotency(
  database: Kysely<DatabaseSchema>,
  input: DelegateThreadRequest,
): Promise<DelegatedThreadResult | null> {
  return findDelegatedThreadByIdempotencyInStore(database, input);
}
export async function hasHumanIncludedPlace(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
  part: PlaceContentPart,
): Promise<boolean> {
  const row = await database
    .selectFrom("messages")
    .leftJoin("threadInputs", "threadInputs.messageId", "messages.id")
    .select("messages.id")
    .where("messages.threadId", "=", threadId)
    .where(sql<string>`messages.author->>'kind'`, "=", "human")
    .where(sql<boolean>`messages.content @> ${JSON.stringify([part])}::jsonb`)
    .where((eb) =>
      eb.or([eb("threadInputs.state", "is", null), eb("threadInputs.state", "!=", "cancelled")]),
    )
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}
export async function delegateThread(
  database: Kysely<DatabaseSchema>,
  input: DelegateThreadRequest,
): Promise<DelegatedThreadResult> {
  return commitPersonalMutation(database, (transaction) =>
    delegateThreadInTransaction(transaction, input),
  );
}
export async function delegateAdmittedThread(
  database: Kysely<DatabaseSchema>,
  request: AdmittedThreadDelegationRequest,
  executionNow: () => number = Date.now,
): Promise<DelegatedThreadResult> {
  assertThreadMutationAdmission(request.admission, "thread.delegate", request.input);
  return commitPersonalMutation(database, async (transaction) => {
    await admitThreadMutation(transaction, request.admission, "check", executionNow);
    await lockDelegationIdempotency(transaction, request.input);
    if (request.admission.kind !== "watch") {
      await admitThreadMutation(transaction, request.admission, "admit", executionNow);
      return delegateThreadInTransaction(transaction, request.input);
    }
    // Watch admission locks `trigger_watch_activations` (191), which sits after `threads` (189),
    // so prelock its lineage connection (113) before delegation establishes the thread prefix.
    await lockLineageConnection(
      transaction,
      await bindingAgentConnectionId(
        transaction,
        `watch:${request.admission.request.activationId}`,
      ),
    );
    const result = await delegateThreadInTransaction(transaction, request.input);
    await admitThreadMutation(transaction, request.admission, "admit", executionNow);
    return result;
  });
}

/**
 * `check` runs lock-free before idempotency so a dead binding or invalid target fails before
 * taking locks. `admit` acquires the lineage connection and source execution fence in declared
 * lock order (`agent`/`trigger` before the mutation; `watch` after `threads` with its connection
 * already held).
 */
async function admitThreadMutation(
  transaction: Transaction<DatabaseSchema>,
  admission: ThreadMutationAdmission,
  mode: AdmissionMode,
  executionNow: () => number = Date.now,
): Promise<void> {
  if (admission.kind === "agent") {
    await admitRunToolCallInTransaction(transaction, admission.request, mode, executionNow);
  } else if (admission.kind === "trigger") {
    await admitTriggerControlRequestInTransaction(transaction, admission.request, mode);
  } else {
    await admitWatchControlRequestInTransaction(transaction, admission.request, mode);
  }
}
export async function cancelAssignment(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: CancelAssignmentInput & {
    readonly admission?: RunToolAdmissionInput;
  },
  executionNow: () => number = Date.now,
): Promise<CancelAssignmentResult> {
  if (
    input.admission &&
    (input.admission.action !== "assignment.cancel" ||
      input.admission.runId !== input.actorRunId ||
      input.admission.requestedBy !== input.requestedBy)
  ) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Assignment cancel admission disagrees with Run",
    });
  }
  const result = await commitPersonalMutation(database, async (transaction) => {
    if (input.admission) {
      await admitRunToolCallInTransaction(transaction, input.admission, "check", executionNow);
    }
    await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
    if (input.admission) {
      await admitRunToolCallInTransaction(transaction, input.admission, "admit", executionNow);
    }
    return cancelAssignmentInTransaction(transaction, input);
  });
  const cleanup = await drainAssignmentCancellation(database, links, input.assignmentId);
  return { ...result, ...cleanup };
}

export function drainPendingAssignmentReturns(
  database: Kysely<DatabaseSchema>,
  limit?: number,
): Promise<AssignmentReturnDrain> {
  return drainPendingAssignmentReturnsInStore(database, limit);
}
export function drainAssignmentReturn(
  database: Kysely<DatabaseSchema>,
  assignmentId: AssignmentId,
): Promise<"settled" | "waiting" | "held"> {
  return drainAssignmentReturnInStore(database, assignmentId);
}
export async function updateThreadExecutionSelection(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly authority?: ThreadCallerAuthority;
    readonly continuationIdentity: ProviderContinuationIdentity;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly idempotencyKey: string;
    readonly modelSelection: ModelSelection;
    readonly requestedBy: UserId;
    /**
     * A released app's Start fresh: the session the task could go on in is let go of, and the
     * next Run opens one with the conversation so far. One in use is left alone.
     */
    readonly startsFresh?: true;
    readonly threadId: ThreadId;
  },
): Promise<{
  readonly asOfSequence: Sequence;
  readonly thread: Thread;

  readonly wasDuplicate: boolean;
}> {
  const modelSelection = ModelSelectionSchema.parse(input.modelSelection);
  const continuationIdentity = ProviderContinuationIdentitySchema.parse(input.continuationIdentity);
  // As a creation's: what the caller asked. The Host reads the model's native id and the
  // continuation identity off the live catalog, which can change before a retry.
  const { nativeModelId: _nativeModelId, ...requestedSelection } = modelSelection;
  const requestPayload = {
    harnessInstanceId: input.harnessInstanceId,
    modelSelection: requestedSelection,
    threadId: input.threadId,
  };
  return commitPersonalMutation(
    database,
    async (transaction, mutation) => {
      await requirePersonalOwner(transaction, input.requestedBy);
      const peek = await transaction
        .selectFrom("threads")
        .select([
          "id",
          "harnessInstanceId",
          "status",
          "failureCode",
          "doneAt",
          "pendingRequestCount",
          "purpose",
        ])
        .where("id", "=", input.threadId)
        .where("removedAt", "is", null)
        .executeTakeFirst();
      let peekResumeRunId: RunId | null = null;
      if (
        peek &&
        peek.harnessInstanceId !== input.harnessInstanceId &&
        peek.status === "failed" &&
        peek.failureCode === harnessUsageLimitFailureCode &&
        peek.doneAt === null &&
        peek.pendingRequestCount === 0 &&
        peek.purpose !== "voice"
      ) {
        const latestRun = await transaction
          .selectFrom("runs")
          .select(["id", "harnessInstanceId"])
          .where("threadId", "=", peek.id)
          .orderBy("runOrdinal", "desc")
          .limit(1)
          .executeTakeFirst();
        if (latestRun?.harnessInstanceId === peek.harnessInstanceId) peekResumeRunId = latestRun.id;
      }
      const keys = peekResumeRunId
        ? [input.idempotencyKey, usageLimitResumeKey(peekResumeRunId)].sort()
        : [input.idempotencyKey];
      for (const key of keys) await lockCommandIdempotency(transaction, input.requestedBy, key);
      if (!input.authority)
        await transaction
          .selectFrom("personalSettings")
          .select("ownerId")
          .where("ownerId", "=", input.requestedBy)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
      if (input.authority)
        await lockThreadCaller(
          transaction,
          input.authority,
          peekResumeRunId ? [peekResumeRunId] : [],
        );
      else if (peekResumeRunId)
        await transaction
          .selectFrom("runs")
          .select("id")
          .where("id", "=", peekResumeRunId)
          .where("threadId", "=", input.threadId)
          .forNoKeyUpdate()
          .executeTakeFirst();
      const existingCommand = await findCommandByIdempotency(
        transaction,
        input.requestedBy,
        input.idempotencyKey,
      );
      if (existingCommand) {
        if (
          existingCommand.type !== "thread.execution.update" ||
          existingCommand.threadId !== input.threadId ||
          !isDeepStrictEqual(existingCommand.payload, requestPayload)
        ) {
          throw idempotencyConflict(input.idempotencyKey);
        }
        const current = await transaction
          .selectFrom("threads")
          .selectAll()
          .select([
            threadPendingRequestsSelection,
            threadVisitSelection,
            threadProviderSessionSelection,
            threadContinuationIdentitySelection,
          ])
          .where("id", "=", input.threadId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
        await requireExecutionEnvironmentAccess(
          transaction,
          current.environmentId,
          input.requestedBy,
          "Only the execution owner can change this task's AI account",
        );
        await assertThreadCaller(transaction, input.authority, { threadId: current.id });
        return {
          asOfSequence: await threadMutationHead(transaction, current.id),
          thread: threadFromRow(current),
          wasDuplicate: true,
        };
      }
      const observed = await transaction
        .selectFrom("threads")
        .where("id", "=", input.threadId)
        .where("removedAt", "is", null)
        .executeTakeFirst();
      if (!observed)
        throw new OpensteerError({
          code: "not_found",
          message: "Task not found",
        });
      const requestedHarness = await transaction
        .selectFrom("harnessInstances")
        .select(["driverKind", "enabled", "environmentId", "name"])
        .where("id", "=", input.harnessInstanceId)
        .forShare()
        .executeTakeFirst();
      if (!requestedHarness?.enabled) {
        throw new OpensteerError({
          code: "conflict",
          message: "AI engine is unavailable",
        });
      }
      const thread = await transaction
        .selectFrom("threads")
        .selectAll()
        .select([
          threadPendingRequestsSelection,
          threadVisitSelection,
          threadProviderSessionSelection,
          threadContinuationIdentitySelection,
        ])
        .where("id", "=", input.threadId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await requireExecutionEnvironmentAccess(
        transaction,
        thread.environmentId,
        input.requestedBy,
        "Only the execution owner can change this task's AI account",
      );
      if (input.authority)
        await assertAccountOwnerStays(transaction, thread, input.harnessInstanceId);
      if (requestedHarness.environmentId !== thread.environmentId) {
        throw new OpensteerError({
          code: "bad_request",
          message: "AI account belongs to a different computer",
        });
      }
      if (requestedHarness.driverKind !== continuationIdentity.driverKind) {
        throw new OpensteerError({
          code: "bad_request",
          message: "AI engine continuation identity does not match its driver",
        });
      }
      // Choosing records the task's choice and nothing else, so it never waits for a reply in
      // progress and picking back loses nothing. The next Run applies it as it starts
      // (`startRunOnTaskChoice`). The session the person sees is the active one until then.
      if (input.startsFresh && input.harnessInstanceId === thread.harnessInstanceId)
        await transaction
          .updateTable("providerSessions")
          .set({ active: false, updatedAt: new Date() })
          .where("threadId", "=", thread.id)
          .where("active", "=", true)
          .where(({ exists, not, selectFrom }) =>
            not(
              exists(
                selectFrom("runs")
                  .select("runs.id")
                  .whereRef("runs.providerSessionId", "=", "providerSessions.id")
                  .where("runs.status", "in", nonTerminalRunStatuses),
              ),
            ),
          )
          .execute();
      let actualResumeRunId: RunId | null = null;
      if (
        input.harnessInstanceId !== thread.harnessInstanceId &&
        thread.status === "failed" &&
        thread.failureCode === harnessUsageLimitFailureCode &&
        thread.doneAt === null &&
        thread.pendingRequestCount === 0 &&
        thread.purpose !== "voice"
      ) {
        const latestRun = await transaction
          .selectFrom("runs")
          .select(["id", "harnessInstanceId"])
          .where("threadId", "=", thread.id)
          .orderBy("runOrdinal", "desc")
          .limit(1)
          .executeTakeFirst();
        if (latestRun?.harnessInstanceId === thread.harnessInstanceId)
          actualResumeRunId = latestRun.id;
      }
      if (actualResumeRunId !== peekResumeRunId)
        throw new TransactionScopeChanged("Task changed while updating AI account");
      await assertThreadCaller(transaction, input.authority, {
        threadId: thread.id,
        activate: actualResumeRunId !== null,
      });
      const now = new Date();
      if (!input.authority)
        await rememberExecutionChoice(transaction, input.requestedBy, {
          selection: {
            environmentId: thread.environmentId,
            harnessInstanceId: input.harnessInstanceId,
            modelSelection,
          },
          picked: true,
          accessMode: thread.accessMode,
        });
      const selectionChanged =
        input.harnessInstanceId !== thread.harnessInstanceId ||
        !isDeepStrictEqual(modelSelection, thread.modelSelection);
      const leavesLimit = selectionChanged && thread.failureCode === harnessUsageLimitFailureCode;
      let row = await transaction
        .updateTable("threads")
        .set({
          harnessInstanceId: input.harnessInstanceId,
          modelSelection: jsonValue(modelSelection),
          // It was set for the limit the task moves away from. Calling it off still stands unless
          // moving onto another account resumes the stopped task right away.
          ...(actualResumeRunId !== null || (leavesLimit && thread.limitRecovery?.autoResume)
            ? { limitRecovery: null }
            : {}),
          updatedAt: now,
        })
        .where("id", "=", thread.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      if (actualResumeRunId !== null) {
        await resumeLimitedThread(transaction, row, {
          requestedBy: input.requestedBy,
          runId: actualResumeRunId,
          switchedTo: requestedHarness.name || requestedHarness.driverKind,
        });
        row = await transaction
          .selectFrom("threads")
          .selectAll()
          .where("id", "=", thread.id)
          .executeTakeFirstOrThrow();
      } else if (leavesLimit) {
        // Nothing goes on by itself any more: what waits for this task's result gets it now.
        markOwnWorkChanged(transaction, thread.id);
        await projectThreadState(transaction, thread.id, now, true);
        row = await transaction
          .selectFrom("threads")
          .selectAll()
          .where("id", "=", thread.id)
          .executeTakeFirstOrThrow();
      }
      const parsedThread = {
        ...threadFromRow({ ...thread, ...row }),
        returnHint: await compactionReturnHint(transaction, thread.id),
      };
      await transaction
        .insertInto("commands")
        .values({
          actorPrincipalId: await principalIdForUser(transaction, input.requestedBy),
          authoritySource: jsonValue(callerAuthoritySource(input.authority, input.requestedBy)),
          dispatcherId: null,
          environmentId: thread.environmentId,
          id: createId("command"),
          idempotencyKey: input.idempotencyKey,
          lastError: null,
          payload: jsonValue(requestPayload),
          requestedBy: input.requestedBy,
          runId: null,
          status: "succeeded",
          threadId: thread.id,
          type: "thread.execution.update",
        })
        .executeTakeFirstOrThrow();
      await publishThreadSummary(transaction, thread.id);
      // A Run that waits for the account the task leaves can start on this one.
      if (input.harnessInstanceId !== thread.harnessInstanceId)
        await wakeExecutionCommands(transaction);
      if (thread.usageLimitResetAt || row.usageLimitResetAt)
        mutation.react({ type: "usageLimitRecoveryChanged" });
      return {
        asOfSequence: await threadMutationHead(transaction, parsedThread.id),
        thread: parsedThread,
        wasDuplicate: false,
      };
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}
/**
 * An engine that moved a task's conversation to another model stays there: asked for the old one,
 * it would only move again. The task shows what answers now, unless the person has chosen since.
 */
export function followEngineModel(
  database: Kysely<DatabaseSchema>,
  environmentIds: readonly EnvironmentId[],
  change: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly from: ModelSelection["modelId"];
    readonly to: ModelSelection["modelId"];
  },
): Promise<void> {
  return commitPersonalMutation(database, async (transaction) => {
    const thread = await transaction
      .selectFrom("threads")
      .innerJoin("runs", "runs.harnessInstanceId", "threads.harnessInstanceId")
      .select("threads.modelSelection")
      .where("threads.id", "=", change.threadId)
      .where("threads.environmentId", "in", environmentIds)
      .where("runs.id", "=", change.runId)
      .where("runs.threadId", "=", change.threadId)
      .forNoKeyUpdate("threads")
      .executeTakeFirst();
    if (!thread || thread.modelSelection.modelId !== change.from) return;
    const { nativeModelId: _native, ...selection } = thread.modelSelection;
    await transaction
      .updateTable("threads")
      .set({ modelSelection: jsonValue({ ...selection, modelId: change.to }) })
      .where("id", "=", change.threadId)
      .execute();
    await publishThreadSummary(transaction, change.threadId);
  });
}

/**
 * A chat that is back wakes the work it held: each task in its lineage with a message waiting
 * starts it, in queue order, each in its own transaction (the task first, then what its Run
 * needs, as any queued Run is started); its Runs that were held, unlisted, while it waited are
 * listed again, and its automations' schedules are due again (both loops are woken once). The Home's messages that waited are woken by
 * the service with this (`ChannelService`).
 */
export async function wakeChatQueues(
  database: Kysely<DatabaseSchema>,
  channelConnectionId: string,
): Promise<void> {
  await wakeQueues(
    database,
    database
      .selectFrom("threads")
      .innerJoin("agentConnections", "agentConnections.id", "threads.originConnectionId")
      .innerJoin("channelAccounts", "channelAccounts.id", "agentConnections.bridgeAccountId")
      .select("threads.id")
      .where("channelAccounts.connectionId", "=", channelConnectionId as never)
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("threadInputs")
            .select("threadInputs.messageId")
            .whereRef("threadInputs.threadId", "=", "threads.id")
            .where("threadInputs.state", "=", "pending")
            .where("threadInputs.policy", "=", "queue"),
        ),
      )
      .orderBy("threads.id"),
  );
}

/**
 * The same for every agent and chat as the company's limit on them comes or goes (`agentsHeld`):
 * what waited starts, or its queue says why it waits.
 */
export async function refreshAgentQueues(
  database: Kysely<DatabaseSchema>,
  resumed?: readonly string[],
): Promise<void> {
  await wakeQueues(
    database,
    database
      .selectFrom("threadInputs")
      .innerJoin("threads", "threads.id", "threadInputs.threadId")
      .select("threads.id")
      .distinct()
      .where("threadInputs.state", "=", "pending")
      .where("threadInputs.policy", "=", "queue")
      // A task Stop still holds its queue. A personal task can also have an agent’s input.
      .where(
        resumed
          ? sql<boolean>`coalesce(threads.origin_connection_id, thread_inputs.connection_id) = any(${[...resumed]}::text[])`
          : sql<boolean>`(threads.origin_connection_id is not null or thread_inputs.connection_id is not null)`,
      )
      .orderBy("threads.id"),
    true,
  );
}

async function wakeQueues(
  database: Kysely<DatabaseSchema>,
  waiting: { execute(): Promise<readonly { readonly id: ThreadId }[]> },
  /** Whether a queue is told again too, where nothing in it started. */
  tell = false,
): Promise<void> {
  const tasks = await waiting.execute();
  for (const task of tasks)
    await commitPersonalMutation(database, async (transaction) => {
      await lockThreadRow(transaction, task.id);
      const thread = await transaction
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", task.id)
        .executeTakeFirst();
      if (!thread) return;
      await ensureQueuedRun(transaction, thread);
      if (tell) await refreshInputQueue(transaction, task.id);
    });
  // Its held Runs are listed again, and its automations' schedules, which did not fire while it
  // waited, are due again: both loops are woken by this commit.
  await commitPersonalMutation(database, async (transaction) => {
    await wakeExecutionCommands(transaction);
    await wakeTriggerSchedules(transaction);
  });
}

export async function resumeThreadInputQueue(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly authority?: ThreadCallerAuthority;
    readonly idempotencyKey: string;
    readonly requestedBy: UserId;
    readonly runId?: import("@opensteer/core").RunId | undefined;
    readonly threadId: ThreadId;
  },
): Promise<{
  readonly asOfSequence: Sequence;
  readonly thread: Thread;
}> {
  return commitPersonalMutation(database, (tx) =>
    withThreadCallerTransaction(tx, input, async (transaction) => {
      await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
      const resumeRun = input.runId
        ? await transaction
            .selectFrom("runs")
            .select(["id", "status", "runOrdinal", "requestedBy"])
            .where("id", "=", input.runId)
            .where("threadId", "=", input.threadId)
            .forNoKeyUpdate()
            .executeTakeFirst()
        : null;
      const observed = await transaction
        .selectFrom("threads")
        .where("id", "=", input.threadId)
        .where("removedAt", "is", null)
        .executeTakeFirst();
      if (!observed)
        throw new OpensteerError({
          code: "not_found",
          message: "Task not found",
        });
      await lockThreadRow(transaction, input.threadId);
      const thread = await transaction
        .selectFrom("threads")
        .selectAll()
        .select([
          threadPendingRequestsSelection,
          threadVisitSelection,
          threadProviderSessionSelection,
          threadContinuationIdentitySelection,
        ])
        .where("id", "=", input.threadId)
        .executeTakeFirstOrThrow();
      await assertThreadCaller(transaction, input.authority, {
        threadId: input.threadId,
        activate: true,
      });
      await requirePersonalOwner(transaction, input.requestedBy);
      if (thread.status === "archived")
        throw new OpensteerError({
          code: "conflict",
          message: "Archived tasks cannot run",
        });
      const payload = {
        type: "thread.inputQueue.resume",
        ...(input.runId ? { runId: input.runId } : {}),
        threadId: input.threadId,
      };
      const existing = await findCommandByIdempotency(
        transaction,
        input.requestedBy,
        input.idempotencyKey,
      );
      if (existing) {
        if (!isDeepStrictEqual(existing.payload, payload))
          throw idempotencyConflict(input.idempotencyKey);
        return {
          asOfSequence: await threadMutationHead(transaction, thread.id),
          thread: threadFromRow(thread),
        };
      }
      await assertPersonMayContinue(
        transaction,
        input.requestedBy,
        thread.originConnectionId,
        "activate",
      );
      if (input.runId) {
        if (
          !resumeRun ||
          resumeRun.requestedBy !== input.requestedBy ||
          resumeRun.runOrdinal !== thread.nextRunOrdinal - 1 ||
          thread.unconfirmedStopRunId !== null ||
          !["failed", "interrupted"].includes(resumeRun.status) ||
          thread.doneAt ||
          thread.pendingRequestCount
        )
          throw new OpensteerError({
            code: "conflict",
            message: "This reply can no longer be resumed.",
          });
        await requireExecutionEnvironmentAccess(
          transaction,
          thread.environmentId,
          input.requestedBy,
          "This computer cannot resume the task.",
        );
        const waiting = await transaction
          .selectFrom("threadWorkInputs")
          .select("messageId")
          .where("threadId", "=", thread.id)
          .where("state", "=", "pending")
          .executeTakeFirst();
        if (waiting)
          throw new OpensteerError({
            code: "conflict",
            message: "Resume the waiting messages first.",
          });
        const unknown = await transaction
          .selectFrom("threadInputs")
          .select("messageId")
          .where("runId", "=", resumeRun.id)
          .where("state", "=", "unknown")
          .executeTakeFirst();
        if (unknown)
          throw new OpensteerError({
            code: "conflict",
            message: "Delivery is unconfirmed. Check the task before continuing.",
          });
        await resumeLimitedThread(transaction, thread, {
          requestedBy: input.requestedBy,
          runId: input.runId,
          manualKey: input.idempotencyKey,
        });
      }
      await transaction
        .insertInto("commands")
        .values({
          actorPrincipalId: await principalIdForUser(transaction, input.requestedBy),
          authoritySource: jsonValue(callerAuthoritySource(input.authority, input.requestedBy)),
          dispatcherId: null,
          environmentId: thread.environmentId,
          id: createId("command"),
          idempotencyKey: input.idempotencyKey,
          lastError: null,
          payload: jsonValue(payload),
          requestedBy: input.requestedBy,
          runId: null,
          status: "succeeded",
          threadId: thread.id,
          type: payload.type,
        })
        .execute();
      if (!input.runId) {
        if (thread.inputQueuePaused) {
          await transaction
            .updateTable("threads")
            .set({ inputQueuePaused: false, inputQueuePausedBy: null, updatedAt: new Date() })
            .where("id", "=", thread.id)
            .execute();
          await refreshInputQueue(transaction, thread.id);
          await publishRunQueue(transaction, thread.id);
        }
        await ensureQueuedRun(transaction, { ...thread, inputQueuePaused: false });
        await projectThreadState(transaction, thread.id, new Date(), thread.inputQueuePaused);
      }
      const current = await transaction
        .selectFrom("threads")
        .selectAll()
        .select([
          threadPendingRequestsSelection,
          threadVisitSelection,
          threadProviderSessionSelection,
          threadContinuationIdentitySelection,
        ])
        .where("id", "=", thread.id)
        .executeTakeFirstOrThrow();
      return {
        asOfSequence: await threadMutationHead(transaction, current.id),
        thread: threadFromRow(current),
      };
    }),
  );
}
interface ThreadEditInput {
  readonly authority?: ThreadCallerAuthority;
  readonly idempotencyKey: string;
  readonly requestedBy: UserId;
  readonly actorRunId?: RunId;
  readonly admission?: RunToolAdmissionInput;
  readonly threadId: ThreadId;
}

/**
 * One edit of a task's own row, by its person or by an agent admitted to write it: its title,
 * icon or group. `apply` writes the row and publishes what the edit changed; a replay of the same
 * command writes nothing.
 */
async function editThread(
  database: Kysely<DatabaseSchema>,
  input: ThreadEditInput,
  edit: {
    readonly type: "thread.rename" | "thread.icon.set" | "thread.group.set" | "thread.chat.set";
    readonly payload: Readonly<Record<string, unknown>>;
    readonly action: Parameters<typeof requireThreadWriteAuthority>[3];
    readonly apply: (
      transaction: Transaction<DatabaseSchema>,
      thread: ThreadRow,
    ) => Promise<ThreadRow>;
  },
): Promise<ThreadUpdateResult> {
  return commitPersonalMutation(
    database,
    async (transaction) => {
      await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
      await lockThreadCaller(transaction, input.authority);
      const existing = await findCommandByIdempotency(
        transaction,
        input.requestedBy,
        input.idempotencyKey,
      );
      if (
        existing &&
        (existing.type !== edit.type || !isDeepStrictEqual(existing.payload, edit.payload))
      ) {
        throw idempotencyConflict(input.idempotencyKey);
      }
      if (input.admission && !input.authority)
        await lockLineageConnection(
          transaction,
          await bindingAgentConnectionId(transaction, `run:${input.admission.runId}`),
        );
      if (input.actorRunId)
        await transaction
          .selectFrom("runs")
          .select("id")
          .where("id", "=", input.actorRunId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
      await admitThreadWrite(transaction, input);
      const destination = await lockThreadNameDestinations(transaction, input.threadId);
      if (!destination)
        throw new OpensteerError({
          code: "not_found",
          message: "Task not found",
        });
      const thread = await transaction
        .selectFrom("threads")
        .selectAll()
        .select([
          threadPendingRequestsSelection,
          threadVisitSelection,
          threadProviderSessionSelection,
          threadContinuationIdentitySelection,
        ])
        .where("id", "=", input.threadId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!thread)
        throw new OpensteerError({
          code: "not_found",
          message: "Task not found",
        });
      await requireThreadWriteAuthority(transaction, thread, input, edit.action);
      if (existing)
        return {
          asOfSequence: await threadMutationHead(transaction, thread.id),
          thread: threadFromRow(thread),
        };
      const row = await edit.apply(transaction, thread);
      const actorPrincipalId = await principalIdForUser(transaction, input.requestedBy);
      await transaction
        .insertInto("commands")
        .values({
          actorPrincipalId,
          authoritySource: jsonValue(callerAuthoritySource(input.authority, input.requestedBy)),
          dispatcherId: null,
          environmentId: thread.environmentId,
          id: createId("command"),
          idempotencyKey: input.idempotencyKey,
          lastError: null,
          payload: edit.payload,
          requestedBy: input.requestedBy,
          runId: null,
          status: "succeeded",
          threadId: thread.id,
          type: edit.type,
        })
        .executeTakeFirstOrThrow();
      return {
        asOfSequence: await threadMutationHead(transaction, row.id),
        thread: threadFromRow({
          ...thread,
          ...row,
        }),
      };
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}
export async function renameThread(
  database: Kysely<DatabaseSchema>,
  input: ThreadEditInput & { readonly title: string },
): Promise<ThreadUpdateResult> {
  const title = ThreadTitleSchema.parse(input.title);
  return editThread(database, input, {
    type: "thread.rename",
    payload: { threadId: input.threadId, title },
    action: "rename",
    async apply(transaction, thread) {
      const row = await transaction
        .updateTable("threads")
        .set({
          title: outsideName(title, 240) || thread.title,
          titleSource: "chosen",
          updatedAt: new Date(),
        })
        .where("id", "=", thread.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      if (thread.title !== title) {
        await publishThreadSummary(transaction, row.id);
        await refreshAssignmentWorkerSummaries(transaction, row.id);
        await republishPendingRequestsShowing(transaction, row.id, "title");
      }
      return row;
    },
  });
}
export async function setThreadIcon(
  database: Kysely<DatabaseSchema>,
  input: ThreadEditInput & { readonly icon: IconName | null },
): Promise<ThreadUpdateResult> {
  const icon = IconNameSchema.parse(input.icon ?? defaultTaskSymbol);
  return editThread(database, input, {
    type: "thread.icon.set",
    payload: { threadId: input.threadId, icon: input.icon },
    action: "set_icon",
    async apply(transaction, thread) {
      const row = await transaction
        .updateTable("threads")
        .set({
          icon,
          iconSource: "chosen",
          updatedAt: new Date(),
        })
        .where("id", "=", thread.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      if (thread.icon !== icon) {
        await publishThreadSummary(transaction, row.id);
        await refreshAssignmentWorkerSummaries(transaction, row.id);
      }
      return row;
    },
  });
}
/**
 * Makes a task a chat (`Thread.chat`) or an ordinary task again. What counts as unread follows at
 * once: a chat's quiet Runs stop counting, and count again when it is no longer one.
 */
export async function setThreadChat(
  database: Kysely<DatabaseSchema>,
  input: ThreadEditInput & { readonly chat: boolean },
): Promise<ThreadUpdateResult> {
  return editThread(database, input, {
    type: "thread.chat.set",
    payload: { threadId: input.threadId, chat: input.chat },
    action: "set_chat",
    async apply(transaction, thread) {
      if (!isSidebarTask(thread)) throw notAListedTask();
      if (thread.chat === input.chat) return thread;
      const now = new Date();
      await transaction
        .updateTable("threads")
        .set({ chat: input.chat, updatedAt: now })
        .where("id", "=", thread.id)
        .execute();
      await projectThreadState(transaction, thread.id, now, true);
      return transaction
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", thread.id)
        .executeTakeFirstOrThrow();
    },
  });
}
/**
 * Puts a task in one of its person's groups, or in none. It stays where it stands in their order,
 * Pinned and Done tasks included: their group is where they return to. `thread.place` is the
 * person moving it to a place in a group.
 */
export async function setThreadGroup(
  database: Kysely<DatabaseSchema>,
  input: ThreadEditInput & { readonly groupId: TaskGroupId | null },
): Promise<ThreadUpdateResult> {
  return editThread(database, input, {
    type: "thread.group.set",
    payload: { threadId: input.threadId, groupId: input.groupId },
    action: "set_group",
    async apply(transaction, thread) {
      if (!isSidebarTask(thread)) throw notAListedTask();
      if (input.groupId !== null)
        await requireTaskGroup(transaction, thread.createdBy, input.groupId);
      if (thread.groupId === input.groupId) return thread;
      const row = await transaction
        .updateTable("threads")
        .set({ groupId: input.groupId, updatedAt: new Date() })
        .where("id", "=", thread.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await publishThreadSummary(transaction, row.id);
      return row;
    },
  });
}
export async function applyGeneratedThreadName(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly threadId: ThreadId;
    readonly title?: string | undefined;
    readonly icon?: IconName | undefined;
    readonly namingAuthority?: NonNullable<Awaited<ReturnType<typeof getThreadNamingInput>>> & {
      readonly harnessRevision: number;
      readonly expiresAt: number;
    };
  },
): Promise<ThreadId | null> {
  const title =
    input.title === undefined ? undefined : GeneratedThreadTitleSchema.parse(input.title);
  const icon = input.icon === undefined ? undefined : IconNameSchema.parse(input.icon);
  if (title === undefined && icon === undefined) return null;
  return commitPersonalMutation(
    database,
    async (transaction) => {
      if (!(await lockThreadNameDestinations(transaction, input.threadId))) return null;
      if (input.namingAuthority) {
        const authority = input.namingAuthority;
        const current = await getThreadNamingInput(transaction, input.threadId);
        const account = await transaction
          .selectFrom("harnessInstances")
          .selectAll()
          .where("id", "=", authority.harnessInstanceId)
          .executeTakeFirst();
        if (
          !current ||
          current.sourceMessageId !== authority.sourceMessageId ||
          current.principalId !== authority.principalId ||
          current.requestedBy !== authority.requestedBy ||
          Date.now() >= authority.expiresAt ||
          !account?.enabled ||
          account.removedAt ||
          account.runtimeRevision !== authority.harnessRevision ||
          account.environmentId !== authority.environmentId ||
          !(await environmentIsAvailableToUser(
            transaction,
            authority.environmentId,
            authority.requestedBy,
          ))
        )
          return null;
      }
      const renamed =
        title === undefined
          ? undefined
          : await transaction
              .updateTable("threads")
              .set({
                title: outsideName(title, 240) || "Task",
                titleSource: "generated",
                updatedAt: new Date(),
              })
              .where("id", "=", input.threadId)
              .where("titleSource", "=", "provisional")
              .returning("id")
              .executeTakeFirst();
      const marked =
        icon === undefined
          ? undefined
          : await transaction
              .updateTable("threads")
              .set({
                icon,
                iconSource: "generated",
                updatedAt: new Date(),
              })
              .where("id", "=", input.threadId)
              .where("iconSource", "=", "provisional")
              .returning("id")
              .executeTakeFirst();
      if (!renamed && !marked) return null;
      const row = await transaction
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", input.threadId)
        .executeTakeFirstOrThrow();
      await publishThreadSummary(transaction, row.id);
      await refreshAssignmentWorkerSummaries(transaction, row.id);
      if (renamed) await republishPendingRequestsShowing(transaction, row.id, "title");
      return row.id;
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}
export async function updateThreadAccessMode(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly authority?: ThreadCallerAuthority;
    readonly person?: true;
    readonly accessMode: ThreadAccessMode;
    /** The mode it had when the person read and said yes to this one (`comparedDigest`). */
    readonly compared?: string | undefined;
    readonly requestedBy: UserId;
    readonly threadId: ThreadId;
  },
): Promise<ThreadUpdateResult> {
  const accessMode = ThreadAccessModeSchema.parse(input.accessMode);
  return commitPersonalMutation(database, async (transaction) => {
    if (input.authority) {
      await lockThreadCaller(transaction, input.authority);
      await assertThreadCaller(transaction, input.authority, {
        threadId: input.threadId,
        accessMode,
      });
    }
    if (input.person)
      await transaction
        .selectFrom("personalSettings")
        .select("ownerId")
        .where("ownerId", "=", input.requestedBy)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
    const observed = await transaction
      .selectFrom("threads")
      .select(["id", "environmentId"])
      .where("id", "=", input.threadId)
      .where("removedAt", "is", null)
      .executeTakeFirst();
    if (!observed)
      throw new OpensteerError({
        code: "not_found",
        message: "Task not found",
      });
    await requirePersonalOwner(transaction, input.requestedBy);
    await requireExecutionEnvironmentAccess(
      transaction,
      observed.environmentId,
      input.requestedBy,
      "Only the execution owner can change this task's access mode",
    );
    const thread = await transaction
      .selectFrom("threads")
      .selectAll()
      .select([
        threadPendingRequestsSelection,
        threadVisitSelection,
        threadProviderSessionSelection,
        threadContinuationIdentitySelection,
        threadStartedByOtherSelection,
      ])
      .where("id", "=", input.threadId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    assertCompared(input.compared, thread.accessMode);
    assertRaisedWithinCeiling(transaction, thread.accessMode, accessMode);
    if (input.person)
      await rememberExecutionChoice(transaction, input.requestedBy, {
        accessMode,
        selection: {
          environmentId: thread.environmentId,
          harnessInstanceId: thread.harnessInstanceId,
          modelSelection: thread.modelSelection,
        },
      });
    if (thread.accessMode === accessMode)
      return {
        asOfSequence: await threadMutationHead(transaction, observed.id),
        thread: threadFromRow(thread),
      };
    const updatedAt = new Date();
    const row = await transaction
      .updateTable("threads")
      .set({
        accessMode,
        updatedAt,
      })
      .where("id", "=", thread.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const updated = threadFromRow({
      ...thread,
      ...row,
    });
    await publishThreadSummary(transaction, updated.id);
    return { asOfSequence: await threadMutationHead(transaction, updated.id), thread: updated };
  });
}

export async function findThreadCreationByIdempotency(
  database: Kysely<DatabaseSchema>,
  input: CreateThreadInput,
): Promise<ThreadCreationResult | null> {
  return withPersonalReadTransaction(database, async (transaction) => {
    await requirePersonalOwner(transaction, input.createdBy);
    const resolvedInput = {
      ...input,
      accessMode: await resolveCreateThreadAccessMode(transaction, input),
    };
    return (
      (await findExistingThreadCreation(
        transaction,
        resolvedInput,
        canonicalCreateThreadInput(resolvedInput),
      )) ?? null
    );
  });
}
export async function enqueueThreadInput(
  database: Kysely<DatabaseSchema>,
  input: EnqueueThreadInputRequest,
): Promise<EnqueuedThreadInput> {
  return commitPersonalMutation(database, async (transaction) => {
    await lockThreadInputIdempotency(transaction, input);
    await lockThreadCaller(
      transaction,
      input.authority,
      [],
      false,
      input.authority?.kind === "run" ? input.threadId : undefined,
    );
    const result = await enqueueThreadInputInTransaction(transaction, input);
    await assertThreadCaller(transaction, input.authority, {
      threadId: input.threadId,
      enqueue:
        input.authority?.kind === "connection" && input.policy !== "steer" && !input.execution,
    });
    return result;
  });
}
export async function steerThreadInput(
  database: Kysely<DatabaseSchema>,
  input: SteerThreadInputRequest,
): Promise<EnqueuedThreadInput> {
  return commitPersonalMutation(database, async (transaction) => {
    await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
    await lockThreadCaller(transaction, input.authority, [input.expectedRunId]);
    const result = await steerThreadInputInTransaction(transaction, input);
    await assertThreadCaller(transaction, input.authority, {
      threadId: input.threadId,
      activate: true,
    });
    return result;
  });
}
async function lockQueueCaller(
  transaction: Transaction<DatabaseSchema>,
  input: CancelThreadInputRequest | MoveThreadInputRequest,
): Promise<void> {
  // A Run caller and the target's active Runs are locked in one statement, in ID order. The
  // Personal mutation fence keeps that set stable until the queue projection locks it again.
  await lockThreadCaller(
    transaction,
    input.authority,
    [],
    false,
    input.authority?.kind === "run" ? input.threadId : undefined,
  );
}
export async function cancelThreadInput(
  database: Kysely<DatabaseSchema>,
  input: CancelThreadInputRequest,
): Promise<CancelledThreadInput> {
  return commitPersonalMutation(database, async (transaction) => {
    await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
    await lockQueueCaller(transaction, input);
    const result = await cancelThreadInputInTransaction(transaction, input);
    await assertThreadCaller(transaction, input.authority, {
      threadId: input.threadId,
    });
    return result;
  });
}
export async function cancelDisconnectedThreadInput(
  database: Kysely<DatabaseSchema>,
  input: { readonly threadId: ThreadId; readonly messageId: MessageId },
) {
  return commitPersonalMutation(database, (transaction) =>
    cancelDisconnectedThreadInputInTransaction(transaction, input),
  );
}
export async function moveThreadInput(
  database: Kysely<DatabaseSchema>,
  input: MoveThreadInputRequest,
): Promise<MovedThreadInput> {
  return commitPersonalMutation(database, async (transaction) => {
    await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
    await lockQueueCaller(transaction, input);
    const result = await moveThreadInputInTransaction(transaction, input);
    await assertThreadCaller(transaction, input.authority, {
      threadId: input.threadId,
    });
    return result;
  });
}
export async function getThreadInputQueue(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly authority?: ThreadCallerAuthority;
    readonly threadId: ThreadId;
    readonly requestedBy: UserId;
    readonly expectedRevision?: string;
    readonly sessionId?: import("@opensteer/core").AuthSessionId;
  },
) {
  return withPersonalReadTransaction(database, async (transaction) => {
    await assertThreadCaller(transaction, input.authority, {
      threadId: input.threadId,
      readOnly: true,
    });
    const head = await transaction
      .selectFrom("clientSyncState")
      .select("sequence")
      .executeTakeFirstOrThrow();
    return { ...(await readThreadInputQueue(transaction, input)), asOfSequence: head.sequence };
  });
}
export async function enqueueAdmittedThreadInput(
  database: Kysely<DatabaseSchema>,
  request: AdmittedThreadInputRequest,
  executionNow: () => number = Date.now,
): Promise<EnqueuedThreadInput> {
  assertThreadMutationAdmission(request.admission, "thread.message", request.input);
  return commitPersonalMutation(database, async (transaction) => {
    await admitThreadMutation(transaction, request.admission, "check", executionNow);
    await lockCommandIdempotency(
      transaction,
      request.input.requestedBy,
      request.input.idempotencyKey,
    );
    if (request.admission.kind !== "watch") {
      const bindingId =
        request.admission.kind === "agent"
          ? `run:${request.admission.request.runId}`
          : `trigger:${request.admission.request.occurrenceId}`;
      await lockLineageConnection(
        transaction,
        await bindingAgentConnectionId(transaction, bindingId),
      );
      // Lock the target task's active Runs together with any source Run in ascending ID order
      // before admission locks the source Run (120) or Occurrence (123).
      const sourceRunId =
        request.admission.kind === "agent" ? request.admission.request.runId : null;
      await transaction
        .selectFrom("runs")
        .select("id")
        .where((eb) =>
          eb.or([
            ...(sourceRunId ? [eb("id", "=", sourceRunId)] : []),
            eb.and([
              eb("threadId", "=", request.input.threadId),
              eb("status", "in", nonTerminalRunStatuses),
            ]),
          ]),
        )
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      await admitThreadMutation(transaction, request.admission, "admit", executionNow);
      return enqueueThreadInputInTransaction(transaction, request.input);
    }
    // Watch admission locks `trigger_watch_activations` (191), which sits after `threads` (189),
    // so prelock its lineage connection (113) before input enqueue establishes the thread prefix.
    await lockLineageConnection(
      transaction,
      await bindingAgentConnectionId(
        transaction,
        `watch:${request.admission.request.activationId}`,
      ),
    );
    const result = await enqueueThreadInputInTransaction(transaction, request.input);
    await admitThreadMutation(transaction, request.admission, "admit", executionNow);
    return result;
  });
}
