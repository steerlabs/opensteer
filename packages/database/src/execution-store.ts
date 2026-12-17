import { commitPersonalMutation, wakeTriggerSchedules, wakeWatches } from "./personal-mutation.js";
import { publishTranscriptRun } from "./execution-changes.js";
import { publishThreadSummary } from "./thread-status.js";
import { compactionIsEligible } from "./compaction-eligibility.js";
import { freshContextBoundary } from "./fresh-context.js";
import { runContextLineage } from "./run-personal-context.js";
import { personalSettings } from "./personal-settings-store.js";
import { inheritExecutionClock, withPersonalReadTransaction } from "./personal-transaction.js";
import { withDatabaseTransaction } from "./connection.js";
import { issueRunGrant, type RevokedRunGrant } from "./run-grants.js";
import { pendingReplacementAttempt } from "./run-attempts.js";
import { sqlPayloadFlag } from "./steer-delivery.js";
import { earlierBootProvenContained } from "./execution-recovery.js";
import { type CommandRow, type ProviderSessionTable, type DatabaseSchema } from "./schema.js";
import {
  isPlaceContentPart,
  agentGrantAllowsTasks,
  placeContentLabel,
  surrogateSafeCut,
  threadTitleRequestMaxLength,
  type ThreadExecutionBinding,
  type ThreadAccessMode,
  type HarnessId,
  type Message,
  type Run,
  type Thread,
  OpensteerError,
  ThreadExecutionBindingSchema,
  type RunId,
  type RunnerId,
  nonTerminalRunStatuses,
  type MessageId,
  type MessageOrigin,
  MessageIdSchema,
  type UserId,
  type ProviderContinuationIdentity,
  type HarnessInstanceId,
  type ThreadId,
  type GrantId,
  ProviderContinuationIdentitySchema,
  sameProviderContinuationIdentity,
  type EnvironmentId,
  type ProviderSessionId,
} from "@opensteer/core";
import {
  type RunHistoryWindow,
  runHistoryMaxMessages,
  runHistoryMaxSerializedBytes,
} from "@opensteer/protocol";
import { type Kysely, type Transaction, sql } from "kysely";
import {
  jsonValue,
  boundedWindowLimit,
  boundedWindowBytes,
  threadExecutionIsAvailableToUser,
} from "./store-primitives.js";
import {
  messageOriginFromRow,
  messagesFromRows,
  threadPendingRequestsSelection,
  threadVisitSelection,
  threadLatestRunCompletedAtSelection,
  threadProviderSessionSelection,
  threadContinuationIdentitySelection,
  runFromRow,
  threadFromRow,
} from "./thread-row-mappers.js";
import { readRunThreadState } from "./run-thread-state.js";
import { newestMessageWindow } from "./message-window.js";

import { assertSendEligible, executionEnvironmentAdmitted } from "./resource-access.js";
import { hasUncertainEarlierExecution } from "./personal-run-state.js";
import {
  assertActiveExecutionBinding as assertActiveExecutionBindingInStore,
  assertActiveGrant as assertActiveGrantInStore,
  assignmentWasCancelled,
} from "./execution-authority.js";

/**
 * Names the Thread and Run an agent-authored turn came from, resolved once at
 * dispatch so the Runner receives a Host-authored envelope instead of trusting
 * anything the sending model wrote.
 */
export interface RunDispatchContext {
  readonly personalContext: boolean;
  readonly voiceCall?: {
    readonly sessionId: string;
    readonly admittedAt: string;
  };
  readonly command: CommandRow;
  readonly executionBinding: ThreadExecutionBinding | null;
  readonly providerSessionStateLayout: "thread" | "session";
  readonly history: readonly Message[];
  readonly initialContext: {
    readonly finalized: boolean;
    readonly messages: readonly Message[];
    readonly omittedCount: number;
    readonly throughSequence: string | null;
  } | null;
  readonly historyWindow: RunHistoryWindow;
  readonly inputs: readonly Message[];
  readonly inputOrigins: ReadonlyMap<MessageId, MessageOrigin>;
  readonly reports: {
    readonly messages: readonly Message[];
    readonly omittedCount: number;
    readonly throughSequence: string | null;
  };
  /** The ordinal the execution's first event takes. */
  readonly firstOrdinal: number;
  readonly run: Run;
  readonly thread: Thread;
  readonly agentHome: import("@opensteer/core").ComputerFolder;
  /** The Run's own connection and its task's origin, from the rows read above. */
  readonly lineage: {
    /** A chat is somewhere in the task's context lineage, whoever speaks in it. */
    readonly fromChat: boolean;
    /** Only the person ever wrote into this Run's task and its ancestors (`runContextLineage`). */
    readonly personLineage: boolean;
    readonly runConnectionId: string | null;
    readonly taskOriginConnectionId: string | null;
  };
}
function executionBindingFromRow(row: {
  readonly bindingGeneration: ProviderSessionTable["bindingGeneration"];
  readonly createdAt: Date;
  readonly harnessInstanceId: ProviderSessionTable["harnessInstanceId"];
  readonly id: ProviderSessionTable["id"];
  readonly leaseExpiresAt: Date | null;
  readonly providerSessionReference: ProviderSessionTable["providerSessionReference"];
  readonly runnerBootId: ProviderSessionTable["runnerBootId"];
  readonly runnerId: ProviderSessionTable["runnerId"];
  readonly status: ProviderSessionTable["status"];
  readonly threadId: ProviderSessionTable["threadId"];
}): ThreadExecutionBinding {
  if (!row.leaseExpiresAt || !row.runnerBootId || !row.runnerId || row.bindingGeneration < 1) {
    throw new OpensteerError({
      code: "conflict",
      message: "Provider session has no active binding",
    });
  }
  return ThreadExecutionBindingSchema.parse({
    bindingGeneration: row.bindingGeneration,
    createdAt: row.createdAt.toISOString(),
    harnessInstanceId: row.harnessInstanceId,
    leaseExpiresAt: row.leaseExpiresAt.toISOString(),
    providerSessionId: row.id,
    providerSessionReference: row.providerSessionReference,
    runnerBootId: row.runnerBootId,
    runnerId: row.runnerId,
    status: row.status,
    threadId: row.threadId,
  });
}

class RenewOwnerDisabledRollback extends Error {}

/** Renews the leases of the named Runs this Runner boot holds, returning those it renewed. */
export async function renewActiveExecutionBindings(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly activeRunIds: readonly RunId[];
    readonly leaseExpiresAt: Date;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  },
  executionNow: () => number = Date.now,
): Promise<readonly RunId[]> {
  if (!input.activeRunIds.length) return [];
  const runInTransaction = async (transaction: Transaction<DatabaseSchema>) => {
    const runs = await transaction
      .selectFrom("runs")
      .innerJoin("personalSettings", "personalSettings.ownerId", "runs.requestedBy")
      .innerJoin("users", "users.id", "personalSettings.ownerId")
      .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
      .innerJoin("executionEnvironments", "executionEnvironments.id", "runs.environmentId")
      .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
      .select(["runs.id", "runs.providerSessionId", "runs.requestedBy", "runs.bindingGeneration"])
      .where("runs.id", "in", [...input.activeRunIds])
      .where("runs.status", "in", ["starting", "running", "waiting"])
      .whereRef("runs.bindingGeneration", "=", "providerSessions.bindingGeneration")
      .whereRef("executionEnvironments.runnerId", "=", "providerSessions.runnerId")
      // Still a place the person's work may run (the one predicate), in this same statement.
      .where(
        executionEnvironmentAdmitted(
          sql.ref("executionEnvironments.id"),
          sql.ref("runs.requestedBy"),
        ),
      )
      .where("runners.revokedAt", "is", null)
      .where("users.disabledAt", "is", null)
      .where("providerSessions.active", "=", true)
      .where("providerSessions.runnerId", "=", input.runnerId)
      .where("providerSessions.runnerBootId", "=", input.runnerBootId)
      .where("providerSessions.leaseExpiresAt", ">", new Date(executionNow()))
      .orderBy("runs.id")
      .forNoKeyUpdate("runs")
      .execute();
    if (!runs.length) return [];
    // Fence against concurrent Runner revocation / module narrowing (rank 143, after runs 123).
    const runner = await transaction
      .selectFrom("runners")
      .select("id")
      .where("id", "=", input.runnerId)
      .where("revokedAt", "is", null)
      .where(sql<boolean>`allowed_modules ? 'agents'`)
      .forShare()
      .executeTakeFirst();
    if (!runner) return [];
    const sessionIds = [
      ...new Set(runs.flatMap((run) => (run.providerSessionId ? [run.providerSessionId] : []))),
    ].sort();
    const nowAtLock = new Date(executionNow());
    const lockedSessions = sessionIds.length
      ? await transaction
          .selectFrom("providerSessions")
          .select(["id", "bindingGeneration"])
          .where("id", "in", sessionIds)
          .where("active", "=", true)
          .where("runnerId", "=", input.runnerId)
          .where("runnerBootId", "=", input.runnerBootId)
          .where("leaseExpiresAt", ">", nowAtLock)
          .orderBy("id")
          .forNoKeyUpdate()
          .execute()
      : [];
    const sessionGenById = new Map(lockedSessions.map((s) => [s.id, s.bindingGeneration]));
    const liveRuns = runs.filter(
      (run) =>
        run.providerSessionId !== null &&
        sessionGenById.get(run.providerSessionId) === run.bindingGeneration,
    );
    if (!liveRuns.length) return [];
    const liveSessionIds = [...new Set(liveRuns.map((run) => run.providerSessionId!))].sort();
    await transaction
      .updateTable("providerSessions")
      .set({
        leaseExpiresAt: sql<Date>`greatest(lease_expires_at, ${input.leaseExpiresAt})`,
        updatedAt: new Date(),
      })
      .where("id", "in", liveSessionIds)
      .execute();
    // Fence against concurrent owner disable (rank 278, after provider_sessions 200).
    const ownerIds = [...new Set(liveRuns.map((run) => run.requestedBy))].sort();
    const activeOwners = await transaction
      .selectFrom("users")
      .select("id")
      .where("id", "in", ownerIds)
      .where("disabledAt", "is", null)
      .orderBy("id")
      .forShare()
      .execute();
    if (activeOwners.length !== ownerIds.length) throw new RenewOwnerDisabledRollback();
    return liveRuns.map((run) => run.id);
  };
  try {
    return database.isTransaction
      ? await runInTransaction(database as Transaction<DatabaseSchema>)
      : await withDatabaseTransaction(database, (transaction) => {
          inheritExecutionClock(database, transaction);
          return runInTransaction(transaction);
        });
  } catch (error) {
    if (error instanceof RenewOwnerDisabledRollback) return [];
    throw error;
  }
}

/** Whether a Run still has authority to dispatch work to an auxiliary runtime. */
export async function isRunActive(
  database: Kysely<DatabaseSchema>,
  runId: RunId,
): Promise<boolean> {
  const row = await database
    .selectFrom("runs")
    .select("id")
    .where("id", "=", runId)
    .where("status", "in", nonTerminalRunStatuses)
    .executeTakeFirst();
  return row !== undefined;
}
export async function finalizeRunInitialContext(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly commandId: CommandRow["id"];
    readonly messageIds: readonly MessageId[];
  },
): Promise<
  | (NonNullable<RunDispatchContext["initialContext"]> & {
      readonly finalized: true;
    })
  | null
> {
  const selectedIds = MessageIdSchema.array().max(runHistoryMaxMessages).parse(input.messageIds);
  return commitPersonalMutation(database, async (transaction) => {
    const observed = await transaction
      .selectFrom("commands")
      .select(["id", "runId", "threadId", "type"])
      .where("id", "=", input.commandId)
      .executeTakeFirst();
    if (observed?.type !== "run.execute" || !observed.runId || !observed.threadId) {
      throw new OpensteerError({
        code: "conflict",
        message: "Run command is unavailable",
      });
    }
    // Runner terminalization takes the Run lock first. Re-read the Command
    // after that lock so a retry cannot finalize an older dispatch attempt.
    const run = await transaction
      .selectFrom("runs")
      .select(["id", "initialContext", "status", "threadId"])
      .where("id", "=", observed.runId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const command = await transaction
      .selectFrom("commands")
      .select(["dispatcherId", "runId", "status", "threadId", "type"])
      .where("id", "=", input.commandId)
      .executeTakeFirst();
    if (
      !run ||
      run.status !== "starting" ||
      run.threadId !== observed.threadId ||
      command?.status !== "dispatched" ||
      !command.dispatcherId ||
      command.type !== "run.execute" ||
      command.runId !== run.id ||
      command.threadId !== run.threadId
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "Run dispatch no longer owns this initial context",
      });
    }
    const frozen = run.initialContext;
    if (frozen === null) return null;
    let finalized = frozen;
    if (frozen.finalized !== true) {
      let cursor = 0;
      for (const id of selectedIds) {
        while (cursor < frozen.messageIds.length && frozen.messageIds[cursor] !== id) {
          cursor += 1;
        }
        if (cursor === frozen.messageIds.length) {
          throw new OpensteerError({
            code: "bad_request",
            message: "Initial context selection must preserve frozen message order",
          });
        }
        cursor += 1;
      }
      finalized = {
        finalized: true,
        messageIds: selectedIds,
        omittedCount: frozen.omittedCount + frozen.messageIds.length - selectedIds.length,
        throughSequence: frozen.throughSequence,
      };
      if (!Number.isSafeInteger(finalized.omittedCount)) {
        throw new OpensteerError({
          code: "bad_request",
          message: "Initial context count exceeds its limit",
        });
      }
      await transaction
        .updateTable("runs")
        .set({
          initialContext: jsonValue(finalized),
        })
        .where("id", "=", run.id)
        .executeTakeFirstOrThrow();
    }
    const rows = finalized.messageIds.length
      ? await transaction
          .selectFrom("messages")
          .selectAll()
          .where("id", "in", finalized.messageIds)
          .where("threadId", "=", run.threadId)
          .orderBy("sequence", "asc")
          .execute()
      : [];
    if (rows.length !== finalized.messageIds.length) {
      throw new OpensteerError({
        code: "conflict",
        message: "The finalized initial context is incomplete",
      });
    }
    return {
      finalized: true,
      messages: messagesFromRows(rows),
      omittedCount: finalized.omittedCount,
      throughSequence: finalized.throughSequence,
    };
  });
}

/** What a Run's engine cannot see in its own history about its Thread. */
export function loadRunThreadState(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly runId: RunId;
    readonly viewerId: UserId;
  },
) {
  return readRunThreadState(database, input);
}
export async function loadRunDispatchContext(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
  options: { readonly maxItems?: number; readonly maxBytes?: number } = {},
): Promise<RunDispatchContext> {
  const maxHistoryItems = boundedWindowLimit(options.maxItems, runHistoryMaxMessages);
  const maxHistoryBytes = boundedWindowBytes(options.maxBytes, runHistoryMaxSerializedBytes);
  const command = await database
    .selectFrom("commands")
    .selectAll()
    .where("id", "=", commandId)
    .executeTakeFirst();
  if (!command?.runId || !command.threadId) {
    throw new OpensteerError({
      code: "not_found",
      message: "Run command not found",
    });
  }
  const runRow = await database
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", command.runId)
    .executeTakeFirstOrThrow();
  if (runRow.reportContext === null) {
    throw new OpensteerError({
      code: "conflict",
      message: "Run context has not been frozen for dispatch",
    });
  }
  // A restart resumes the session its first attempt already filled: it
  // carries only the messages steered into it, never the frozen context again.
  const replacement = await pendingReplacementAttempt(database, runRow.id);
  const restart = replacement !== undefined;
  const recovery = replacement?.reason === "recovery";
  const includeContext = !restart || (recovery && runRow.startedAt === null);
  const reports =
    includeContext && runRow.reportContext.messageIds.length
      ? messagesFromRows(
          await database
            .selectFrom("messages")
            .selectAll()
            .where("id", "in", runRow.reportContext.messageIds)
            .where("threadId", "=", command.threadId)
            .orderBy("sequence", "asc")
            .execute(),
        )
      : [];
  if (includeContext && reports.length !== runRow.reportContext.messageIds.length) {
    throw new OpensteerError({
      code: "conflict",
      message: "The frozen report context is incomplete",
    });
  }
  const initialContext = includeContext ? runRow.initialContext : null;
  const initialMessages = initialContext?.messageIds.length
    ? messagesFromRows(
        await database
          .selectFrom("messages")
          .selectAll()
          .where("id", "in", initialContext.messageIds)
          .where("threadId", "=", command.threadId)
          .orderBy("sequence", "asc")
          .execute(),
      )
    : [];
  if (initialContext && initialMessages.length !== initialContext.messageIds.length) {
    throw new OpensteerError({
      code: "conflict",
      message: "The frozen initial context is incomplete",
    });
  }
  const [threadRow, inputRows, bindingRow] = await Promise.all([
    database
      .selectFrom("threads")
      .selectAll()
      .select([
        threadPendingRequestsSelection,
        threadVisitSelection,
        threadLatestRunCompletedAtSelection,
        threadProviderSessionSelection,
        threadContinuationIdentitySelection,
      ])
      .where("id", "=", command.threadId)
      .executeTakeFirstOrThrow(),
    recovery
      ? (async () => {
          const incident = await database
            .selectFrom("messages")
            .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
            .selectAll("messages")
            .where("threadInputs.runId", "=", command.runId)
            .where("threadInputs.state", "=", "claimed")
            .where(sql<string>`messages.author->>'kind'`, "=", "platform")
            .where(sql<string>`messages.author->>'cause'`, "=", "run-recovery")
            .orderBy("messages.sequence", "desc")
            .limit(1)
            .execute();
          // Pre-start broken-session recovery rotates onto a fresh session before
          // any prompt is sent, so there is no incident message—deliver the
          // original claimed inputs (plus any steers batched into initial execute)
          // verbatim alongside the fresh initialContext.
          if (incident.length > 0 || runRow.startedAt !== null) return incident;
          return database
            .selectFrom("messages")
            .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
            .leftJoin("commands", "commands.id", "threadInputs.steerCommandId")
            .selectAll("messages")
            .where("messages.runId", "=", command.runId)
            .where("threadInputs.policy", "!=", "report")
            .where("messages.kind", "in", ["input", "run-result", "continuation"])
            .where((expression) =>
              expression.or([
                expression("threadInputs.steerCommandId", "is", null),
                expression.and([
                  expression("commands.type", "=", "run.steer"),
                  sqlPayloadFlag("commands", "batchedInExecute", true),
                ]),
              ]),
            )
            .orderBy("messages.sequence", "asc")
            .execute();
        })()
      : restart
        ? database
            .selectFrom("messages")
            .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
            .leftJoin("commands", "commands.id", "threadInputs.steerCommandId")
            .selectAll("messages")
            .where("threadInputs.runId", "=", command.runId)
            .where("threadInputs.state", "=", "claimed")
            .where("threadInputs.policy", "!=", "report")
            // What an active restart handed over, and what a conversation's dispatch of
            // the replacement took along with it. Deferred restarts wait for this attempt's start.
            .where((expression) =>
              expression.or([
                expression("threadInputs.steerCommandId", "is", null),
                expression.and([
                  expression("commands.type", "=", "run.restart"),
                  sqlPayloadFlag("commands", "deferred", false),
                ]),
              ]),
            )
            .orderBy("messages.sequence", "asc")
            .execute()
        : database
            .selectFrom("messages")
            .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
            .leftJoin("commands", "commands.id", "threadInputs.steerCommandId")
            .selectAll("messages")
            .where("messages.runId", "=", command.runId)
            .where("threadInputs.policy", "!=", "report")
            .where("messages.kind", "in", ["input", "run-result", "continuation"])
            // Exclude non-batched steers and deferred restarts committed after
            // `run.execute` entered `starting`: they deliver once `run.started` fires.
            .where((expression) =>
              expression.or([
                expression("threadInputs.steerCommandId", "is", null),
                expression.and([
                  expression("commands.type", "=", "run.steer"),
                  sqlPayloadFlag("commands", "batchedInExecute", true),
                ]),
              ]),
            )
            .orderBy("messages.sequence", "asc")
            .execute(),
    database
      .selectFrom("providerSessions")
      .selectAll()
      .where("id", "=", runRow.providerSessionId)
      .executeTakeFirst(),
  ]);
  if (inputRows.length === 0) {
    throw new OpensteerError({
      code: "conflict",
      message: "Run has no claimed input batch",
    });
  }
  if (!bindingRow) {
    throw new OpensteerError({
      code: "conflict",
      message: "Run has no exact provider session",
    });
  }
  const firstSequence = inputRows[0]!.sequence;
  const boundary = await freshContextBoundary(database, runRow);
  const [settings, historyRowsDesc] = await Promise.all([
    personalSettings(database),
    database
      .selectFrom("messages")
      .leftJoin("threadInputs", "threadInputs.messageId", "messages.id")
      .selectAll("messages")
      .where("messages.threadId", "=", command.threadId)
      .where("messages.sequence", "<", firstSequence)
      .$if(boundary !== null, (query) => query.where("messages.sequence", ">=", boundary!))
      .where((expression) =>
        expression.or([
          expression("threadInputs.messageId", "is", null),
          expression("threadInputs.state", "=", "delivered"),
        ]),
      )
      .orderBy("messages.sequence", "desc")
      .limit(maxHistoryItems + 1)
      .execute(),
  ]);
  const contextLineage = await runContextLineage(database, runRow.id);
  const historyWindow = newestMessageWindow(
    messagesFromRows(historyRowsDesc),
    maxHistoryItems,
    maxHistoryBytes,
  );
  return {
    command,
    executionBinding:
      bindingRow?.runnerId &&
      bindingRow.runnerBootId &&
      bindingRow.leaseExpiresAt &&
      bindingRow.bindingGeneration > 0
        ? executionBindingFromRow(bindingRow)
        : null,
    providerSessionStateLayout: bindingRow.stateLayout,
    personalContext: contextLineage.personalContext,
    history: historyWindow.items,
    initialContext: initialContext
      ? {
          finalized: initialContext.finalized === true,
          messages: initialMessages,
          omittedCount: initialContext.omittedCount,
          throughSequence: initialContext.throughSequence,
        }
      : null,
    historyWindow: {
      byteCount: historyWindow.byteCount,
      hasEarlier: historyRowsDesc.length > historyWindow.items.length,
      itemCount: historyWindow.items.length,
    },
    inputs: messagesFromRows(inputRows),
    inputOrigins: new Map(
      inputRows.flatMap((row) => {
        const origin = messageOriginFromRow(row);
        return origin ? [[row.id, origin] as const] : [];
      }),
    ),
    reports: !includeContext
      ? {
          messages: [],
          omittedCount: 0,
          throughSequence: null,
        }
      : {
          messages: reports,
          omittedCount: runRow.reportContext.omittedCount,
          throughSequence: runRow.reportContext.throughSequence,
        },
    firstOrdinal: runRow.nextRunnerOrdinal,
    run: runFromRow(runRow),
    lineage: {
      fromChat: contextLineage.fromChat,
      personLineage: contextLineage.personLineage,
      runConnectionId: runRow.connectionId,
      taskOriginConnectionId: threadRow.originConnectionId,
    },
    ...(runRow.voiceSessionId
      ? {
          voiceCall: {
            sessionId: runRow.voiceSessionId,
            admittedAt: runRow.createdAt.toISOString(),
          },
        }
      : {}),
    thread: threadFromRow(threadRow),
    agentHome: settings.agentHome,
  };
}
export async function acquireExecutionBinding(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly bindingLeaseExpiresAt: Date;
    readonly personalContext?: boolean;
    readonly personLineage?: boolean;
    readonly continuationIdentity: ProviderContinuationIdentity;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly leaseTokenHash: string;
    readonly machineBootId?: string | null;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
    readonly runId: RunId;
    readonly threadId: ThreadId;
  },
): Promise<
  ThreadExecutionBinding & {
    readonly grantId: GrantId;
    readonly revokedGrants: readonly RevokedRunGrant[];
  }
> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const continuationIdentity = ProviderContinuationIdentitySchema.parse(
      input.continuationIdentity,
    );
    const run = await transaction
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select([
        "runs.maintenance",
        "runs.connectionId",
        "runs.environmentId",
        "runs.harnessInstanceId",
        "runs.modelSelection",
        "runs.providerSessionId",
        "runs.requestedBy",
        "runs.status",
        "runs.finishIntent",
        "runs.assignmentId",
        "runs.threadId",
        "runs.runOrdinal",
        "threads.originConnectionId",
      ])
      .where("runs.id", "=", input.runId)
      .forNoKeyUpdate("runs")
      .executeTakeFirst();
    if (!run)
      throw new OpensteerError({
        code: "not_found",
        message: "Run not found",
      });
    if (run.threadId !== input.threadId) {
      throw new OpensteerError({
        code: "conflict",
        message: "Run does not match thread",
      });
    }
    if (run.status !== "starting" || run.finishIntent !== null) {
      throw new OpensteerError({
        code: "conflict",
        message: "Run is not awaiting an execution binding",
      });
    }
    if (run.connectionId) {
      // Its lineage still holds the computer the Run would bind on, in the standing statement:
      // narrowed off that computer between claim and binding, it never starts there.
      const connection = await assertSendEligible(
        transaction,
        run.requestedBy,
        run.originConnectionId,
        run.connectionId,
        // A Run is the person's task's work: Stop does not reach it.
        { acting: false, computer: { environmentId: run.environmentId } },
      ).catch((error: unknown) => {
        if (error instanceof OpensteerError && error.code === "not_found") return null;
        throw error;
      });
      if (!connection || !agentGrantAllowsTasks(connection.grant))
        throw new OpensteerError({
          code: "forbidden",
          message: "Run execution authority is no longer active",
        });
    }
    if (
      (await assignmentWasCancelled(transaction, run.assignmentId)) ||
      !(await threadExecutionIsAvailableToUser(transaction, run.threadId, run.requestedBy))
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Run execution authority is no longer active",
      });
    }
    // Parent fences follow ./lock-order.ts; SHARE also permits foreign-key inserts.
    await transaction
      .selectFrom("executionEnvironments")
      .select("id")
      .where("id", "=", run.environmentId)
      .forShare()
      .executeTakeFirstOrThrow();
    const harness = await transaction
      .selectFrom("harnessInstances")
      .select(["driverKind", "enabled"])
      .where("id", "=", input.harnessInstanceId)
      .forShare()
      .executeTakeFirst();
    if (!harness?.enabled) {
      throw new OpensteerError({
        code: "conflict",
        message: "AI engine is unavailable",
      });
    }
    // A Run runs on what it started with: the task's choice may already have moved on.
    const thread = await transaction
      .selectFrom("threads")
      .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
      .select([
        "threads.environmentId",
        "threads.id as threadId",
        "threads.unconfirmedStopRunId",
        "executionEnvironments.runnerId",
      ])
      .where("threads.id", "=", input.threadId)
      .forNoKeyUpdate("threads")
      .executeTakeFirst();
    if (!thread)
      throw new OpensteerError({
        code: "not_found",
        message: "Task not found",
      });
    if (thread.runnerId !== input.runnerId) {
      throw new OpensteerError({
        code: "conflict",
        message: "The connected Runner does not own this thread's execution environment",
      });
    }
    if (run.harnessInstanceId !== input.harnessInstanceId) {
      throw new OpensteerError({
        code: "conflict",
        message: "Run harness does not match this execution",
      });
    }
    if (harness.driverKind !== continuationIdentity.driverKind) {
      throw new OpensteerError({
        code: "conflict",
        message: "Harness continuation identity does not match its driver",
      });
    }
    if (!run.providerSessionId) {
      throw new OpensteerError({
        code: "conflict",
        message: "Historical Run has no known ProviderSession",
      });
    }
    const session = await transaction
      .selectFrom("providerSessions")
      .selectAll()
      .where("id", "=", run.providerSessionId)
      .where("threadId", "=", run.threadId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!session?.active || session.harnessInstanceId !== input.harnessInstanceId) {
      throw new OpensteerError({
        code: "conflict",
        message: "Run's selected provider session is no longer current",
      });
    }
    if (
      run.maintenance &&
      !(await compactionIsEligible(
        transaction,
        input.threadId,
        run.maintenance,
        Date.now(),
        input.runId,
      ))
    )
      throw new OpensteerError({ code: "conflict", message: "Compaction is no longer eligible" });
    const lineage = await runContextLineage(transaction, input.runId);
    if (
      (input.personalContext !== undefined && input.personalContext !== lineage.personalContext) ||
      (session.personalContext !== lineage.personalContext &&
        session.providerSessionReference !== null)
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "Messaging personal context changed before execution",
      });
    if (
      session.personalContext !== lineage.personalContext ||
      session.personLineage !== lineage.personLineage
    )
      await transaction
        .updateTable("providerSessions")
        .set({
          personalContext: lineage.personalContext,
          personLineage: lineage.personLineage,
        })
        .where("id", "=", session.id)
        .execute();
    if (
      session.continuationIdentity &&
      !sameProviderContinuationIdentity(session.continuationIdentity, continuationIdentity)
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "Provider session continuation identity does not match this execution",
      });
    }
    if (thread.unconfirmedStopRunId && thread.unconfirmedStopRunId !== input.runId) {
      const priorAttempt = await transaction
        .selectFrom("runAttempts")
        .select(["runnerId", "runnerBootId", "machineBootId"])
        .where("runId", "=", thread.unconfirmedStopRunId)
        .where("bindingGeneration", "is not", null)
        .orderBy("ordinal", "desc")
        .limit(1)
        .executeTakeFirst();
      const sameBoot =
        priorAttempt !== undefined &&
        priorAttempt.runnerId === input.runnerId &&
        priorAttempt.runnerBootId === input.runnerBootId;
      if (!priorAttempt || sameBoot) {
        throw new OpensteerError({
          code: "conflict",
          message:
            "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
          reason: "previous-stop-unconfirmed",
        });
      }
      const runner = await transaction
        .selectFrom("runners")
        .select(["capabilities", "machineBootId"])
        .where("id", "=", input.runnerId)
        .executeTakeFirstOrThrow();
      const proven = earlierBootProvenContained({
        attemptRunnerId: priorAttempt.runnerId,
        attemptRunnerBootId: priorAttempt.runnerBootId,
        attemptMachineBootId: priorAttempt.machineBootId,
        currentRunnerId: input.runnerId,
        currentRunnerBootId: input.runnerBootId,
        currentMachineBootId:
          input.machineBootId !== undefined ? input.machineBootId : runner.machineBootId,
        earlierBootsContained: runner.capabilities.includes("earlier-boots-contained-v1"),
      });
      if (!proven) {
        throw new OpensteerError({
          code: "conflict",
          message:
            "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
          reason: "previous-stop-unconfirmed",
        });
      }
      const clearedThread = await transaction
        .updateTable("threads")
        .set({ unconfirmedStopRunId: null })
        .where("id", "=", input.threadId)
        .where("unconfirmedStopRunId", "=", thread.unconfirmedStopRunId)
        .returning("environmentId")
        .executeTakeFirst();
      if (clearedThread) {
        await wakeTriggerSchedules(transaction);
        await wakeWatches(transaction, clearedThread.environmentId);
      }
    }
    // A reference only identifies native state; it does not prove that the
    // first input was accepted. Earlier unstarted attempts need an ordered
    // Runner terminal or proof that dispatch never began: a Run that was never
    // bound, or whose execute was never claimed. Without a reference, even a
    // confirmed start cannot be resumed.
    if (
      await hasUncertainEarlierExecution(transaction, {
        threadId: session.threadId,
        providerSessionId: session.id,
        runOrdinal: run.runOrdinal,
        stateLayout: session.stateLayout,
        hasNativeReference: session.providerSessionReference !== null,
      })
    ) {
      throw new OpensteerError({
        code: "conflict",
        message:
          "This AI session has an uncertain native start and cannot be replayed. Choose Start fresh in the AI menu to continue in this conversation.",
      });
    }
    const replacement = await pendingReplacementAttempt(transaction, input.runId);
    if (replacement?.reason === "recovery") {
      const lost = await transaction
        .selectFrom("runAttempts")
        .select(["outcome", "runnerBootId"])
        .where("runId", "=", input.runId)
        .where("bindingGeneration", "is not", null)
        .orderBy("ordinal", "desc")
        .limit(1)
        .executeTakeFirst();
      if (lost?.outcome !== "failed") {
        const runner = await transaction
          .selectFrom("runners")
          .select("capabilities")
          .where("id", "=", input.runnerId)
          .executeTakeFirstOrThrow();
        if (
          lost?.runnerBootId !== input.runnerBootId &&
          !runner.capabilities.includes("earlier-boots-contained-v1")
        ) {
          throw new OpensteerError({
            code: "conflict",
            message: "The Runner restarted before the Run reached a terminal event",
            reason: "earlier-boots-not-contained",
          });
        }
      }
    }
    if (!session.continuationIdentity) {
      await transaction
        .updateTable("providerSessions")
        .set({
          continuationIdentity: jsonValue(continuationIdentity),
          updatedAt: new Date(),
        })
        .where("id", "=", session.id)
        .where("continuationIdentity", "is", null)
        .executeTakeFirstOrThrow();
      await publishThreadSummary(transaction, input.threadId);
    }
    const row = await transaction
      .updateTable("providerSessions")
      .set({
        bindingGeneration: session.bindingGeneration + 1,
        leaseExpiresAt: input.bindingLeaseExpiresAt,
        leaseTokenHash: input.leaseTokenHash,
        runnerBootId: input.runnerBootId,
        runnerId: input.runnerId,
        status: "starting",
        updatedAt: new Date(),
      })
      .where("id", "=", session.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await transaction
      .updateTable("runs")
      .set({
        bindingGeneration: row.bindingGeneration,
      })
      .where("id", "=", input.runId)
      .executeTakeFirstOrThrow();
    mutation.react({ type: "executionDeadlinesChanged" });
    const { grantId, revokedGrants } = await issueRunGrant(transaction, {
      bindingGeneration: row.bindingGeneration,
      connectionId: run.connectionId,
      ...(input.machineBootId !== undefined ? { machineBootId: input.machineBootId } : {}),
      modelSelection: run.modelSelection,
      runId: input.runId,
      runnerBootId: input.runnerBootId,
      runnerId: input.runnerId,
    });
    return {
      ...executionBindingFromRow(row),
      grantId,
      revokedGrants,
    };
  });
}
export async function renewExecutionBinding(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly bindingGeneration: number;
    readonly leaseExpiresAt: Date;
    readonly leaseTokenHash: string;
    readonly machineBootId?: string | null;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
    readonly runId: RunId;
    readonly threadId: ThreadId;
  },
  executionNow: () => number = Date.now,
): Promise<boolean> {
  const run = await database
    .selectFrom("runs")
    .select(["providerSessionId", "threadId"])
    .where("id", "=", input.runId)
    .where("status", "in", ["starting", "running", "waiting"])
    .executeTakeFirst();
  if (!run?.providerSessionId || run.threadId !== input.threadId) return false;
  const result = await database
    .updateTable("providerSessions")
    .set({
      leaseExpiresAt: sql<Date>`greatest(lease_expires_at, ${input.leaseExpiresAt})`,
      updatedAt: new Date(),
    })
    .where("active", "=", true)
    .where("threadId", "=", input.threadId)
    .where("id", "=", run.providerSessionId)
    .where("runnerId", "=", input.runnerId)
    .where("runnerBootId", "=", input.runnerBootId)
    .where("bindingGeneration", "=", input.bindingGeneration)
    .where("leaseTokenHash", "=", input.leaseTokenHash)
    .where("leaseExpiresAt", ">", new Date(executionNow()))
    .executeTakeFirst();
  return result.numUpdatedRows === 1n;
}

export async function runRequester(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly runId: RunId;
    readonly threadId: ThreadId;
  },
): Promise<UserId | null> {
  const row = await database
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select("runs.requestedBy")
    .where("runs.id", "=", input.runId)
    .where("runs.threadId", "=", input.threadId)
    .executeTakeFirst();
  return row?.requestedBy ?? null;
}
export async function assertActiveExecutionBinding(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly bindingGeneration: number;
    readonly environmentId: EnvironmentId;
    readonly requestedBy: UserId;
    readonly runId: RunId;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
    readonly threadId: ThreadId;
  },
  executionNow: () => number = Date.now,
): Promise<void> {
  await withPersonalReadTransaction(database, (transaction) =>
    assertActiveExecutionBindingInStore(transaction, input, executionNow),
  );
}
export async function assertActiveGrant(
  database: Kysely<DatabaseSchema>,
  input: Parameters<typeof assertActiveExecutionBinding>[1] & {
    readonly grantId?: GrantId | undefined;
  },
  executionNow: () => number = Date.now,
): Promise<import("./execution-authority.js").RunLineage> {
  return assertActiveGrantInStore(database, input, executionNow);
}
export async function bindProviderSession(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly bindingGeneration: number;
    readonly engineStart?: "cold" | "warm";
    readonly harnessInstanceId: HarnessInstanceId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerSessionReference: string;
    readonly runId: RunId;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
    readonly threadId: ThreadId;
  },
): Promise<void> {
  const runInTransaction = async (transaction: Transaction<DatabaseSchema>) => {
    const run = await transaction
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select(["runs.providerSessionId", "runs.requestedBy", "runs.status", "runs.threadId"])
      .where("runs.id", "=", input.runId)
      .forNoKeyUpdate("runs")
      .executeTakeFirst();
    if (
      !run ||
      run.threadId !== input.threadId ||
      run.providerSessionId !== input.providerSessionId ||
      !["starting", "running", "waiting"].includes(run.status)
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "Provider session run does not match thread",
      });
    }
    // Fence against concurrent Runner revocation / module narrowing (rank 143, after runs 123).
    const runner = await transaction
      .selectFrom("runners")
      .select("id")
      .where("id", "=", input.runnerId)
      .where("revokedAt", "is", null)
      .where(sql<boolean>`allowed_modules ? 'agents'`)
      .forShare()
      .executeTakeFirst();
    if (
      !runner ||
      !(await threadExecutionIsAvailableToUser(transaction, run.threadId, run.requestedBy))
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Run execution authority is no longer active",
      });
    }
    const result = await transaction
      .updateTable("providerSessions")
      .set({
        providerSessionReference: input.providerSessionReference,
        // A Runner states its binding again after reconnecting, possibly
        // once the Run is already under way; that must not move it back.
        status: sql<
          "ready" | "running"
        >`case when status = 'starting' then 'ready' else status end`,
        updatedAt: new Date(),
      })
      .where("id", "=", input.providerSessionId)
      .where("active", "=", true)
      .where("threadId", "=", input.threadId)
      .where("harnessInstanceId", "=", input.harnessInstanceId as HarnessInstanceId)
      .where("runnerId", "=", input.runnerId)
      .where("runnerBootId", "=", input.runnerBootId)
      .where("bindingGeneration", "=", input.bindingGeneration)
      .where((expression) =>
        expression.or([
          expression("providerSessionReference", "is", null),
          expression("providerSessionReference", "=", input.providerSessionReference),
        ]),
      )
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n) {
      throw new OpensteerError({
        code: "conflict",
        message: "Stale provider session binding",
      });
    }
    // Fence against concurrent owner disable (rank 278, after provider_sessions 200, before run_attempts 288).
    const owner = await transaction
      .selectFrom("users")
      .select("id")
      .where("id", "=", run.requestedBy)
      .where("disabledAt", "is", null)
      .forShare()
      .executeTakeFirst();
    if (!owner) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Run execution authority is no longer active",
      });
    }
    if (input.engineStart) {
      await transaction
        .updateTable("runAttempts")
        .set({
          engineStart: input.engineStart,
        })
        .where("runId", "=", input.runId)
        .where("bindingGeneration", "=", input.bindingGeneration)
        .execute();
    }
  };
  if (database.isTransaction) {
    await runInTransaction(database as Transaction<DatabaseSchema>);
    return;
  }
  await withDatabaseTransaction(database, (transaction) => {
    inheritExecutionClock(database, transaction);
    return runInTransaction(transaction);
  });
}

/**
 * Records that the current attempt finished engine startup and dispatched its prompt,
 * updating the transcript Run card from "Starting" to "Working" without claiming
 * `run.started` durable input delivery proof.
 */
export async function markRunWorking(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly bindingGeneration: number;
    readonly runId: RunId;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
    readonly threadId: ThreadId;
  },
): Promise<boolean> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const run = await transaction
      .selectFrom("runs")
      .select(["id", "bindingGeneration", "requestedBy", "status", "threadId"])
      .where("id", "=", input.runId)
      .forNoKeyUpdate("runs")
      .executeTakeFirst();
    if (
      !run ||
      run.threadId !== input.threadId ||
      run.status !== "starting" ||
      run.bindingGeneration !== input.bindingGeneration
    ) {
      return false;
    }
    if (!(await threadExecutionIsAvailableToUser(transaction, run.threadId, run.requestedBy))) {
      return false;
    }
    const updated = await transaction
      .updateTable("runAttempts")
      .set({ workingAt: mutation.state.now })
      .where("runId", "=", input.runId)
      .where("status", "=", "current")
      .where("bindingGeneration", "=", input.bindingGeneration)
      .where("runnerId", "=", input.runnerId)
      .where("runnerBootId", "=", input.runnerBootId)
      .where("workingAt", "is", null)
      .where("endedAt", "is", null)
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n) return false;
    await publishTranscriptRun(transaction, mutation, input.runId);
    return true;
  });
}

/**
 * What a Run's capability tokens are scoped to, while it holds an active grant
 * for its current binding: the Host reissues them from this alone.
 */
export async function runCapabilityScope(
  database: Kysely<DatabaseSchema>,
  runId: RunId,
): Promise<{
  readonly bindingGeneration: number;
  readonly environmentId: EnvironmentId;
  readonly grantId: GrantId;
  readonly requestedBy: UserId;
  readonly runId: RunId;
  readonly runnerBootId: string;
  readonly runnerId: RunnerId;
  readonly threadId: ThreadId;
} | null> {
  const row = await database
    .selectFrom("runs")
    .innerJoin("grants", (join) =>
      join
        .onRef("grants.runId", "=", "runs.id")
        .onRef("grants.bindingGeneration", "=", "runs.bindingGeneration")
        .on("grants.status", "=", "active"),
    )
    .select([
      "grants.bindingGeneration",
      "grants.id as grantId",
      "grants.runnerBootId",
      "grants.runnerId",
      "runs.environmentId",
      "runs.requestedBy",
      "runs.threadId",
    ])
    .where("runs.id", "=", runId)
    .where("runs.finishIntent", "is", null)
    .where("runs.status", "in", ["starting", "running", "waiting"])
    .executeTakeFirst();
  if (!row) return null;
  return {
    bindingGeneration: row.bindingGeneration,
    environmentId: row.environmentId,
    grantId: row.grantId,
    requestedBy: row.requestedBy,
    runId,
    runnerBootId: row.runnerBootId,
    runnerId: row.runnerId,
    threadId: row.threadId,
  };
}

/**
 * Capability scope plus the Run facts needed to re-issue identical Run MCP tool claims on
 * credential refresh (`driverKind`, effective `accessMode`, and `personalContext`).
 */
export async function runToolRefreshScope(
  database: Kysely<DatabaseSchema>,
  runId: RunId,
): Promise<{
  readonly scope: {
    readonly bindingGeneration: number;
    readonly environmentId: EnvironmentId;
    readonly grantId: GrantId;
    readonly requestedBy: UserId;
    readonly runId: RunId;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
    readonly threadId: ThreadId;
  };
  readonly accessMode: ThreadAccessMode;
  readonly driverKind?: HarnessId;
  readonly personalContext: boolean;
} | null> {
  const row = await database
    .selectFrom("runs")
    .innerJoin("grants", (join) =>
      join
        .onRef("grants.runId", "=", "runs.id")
        .onRef("grants.bindingGeneration", "=", "runs.bindingGeneration")
        .on("grants.status", "=", "active"),
    )
    .leftJoin("harnessInstances", "harnessInstances.id", "runs.harnessInstanceId")
    .leftJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
    .select([
      "grants.bindingGeneration",
      "grants.id as grantId",
      "grants.runnerBootId",
      "grants.runnerId",
      "harnessInstances.driverKind",
      "providerSessions.personalContext",
      "runs.accessMode",
      "runs.admittedAccessMode",
      "runs.environmentId",
      "runs.requestedBy",
      "runs.threadId",
    ])
    .where("runs.id", "=", runId)
    .where("runs.finishIntent", "is", null)
    .where("runs.status", "in", ["starting", "running", "waiting"])
    .executeTakeFirst();
  if (!row) return null;
  return {
    scope: {
      bindingGeneration: row.bindingGeneration,
      environmentId: row.environmentId,
      grantId: row.grantId,
      requestedBy: row.requestedBy,
      runId,
      runnerBootId: row.runnerBootId,
      runnerId: row.runnerId,
      threadId: row.threadId,
    },
    accessMode: row.admittedAccessMode ?? row.accessMode,
    ...(row.driverKind ? { driverKind: row.driverKind } : {}),
    personalContext: row.personalContext ?? true,
  };
}

/** First admitted work owns naming authority, independently of its Run lifetime. */
export async function getThreadNamingInput(database: Kysely<DatabaseSchema>, threadId: ThreadId) {
  const thread = await database
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", threadId)
    .executeTakeFirst();
  if (!thread || thread.status === "archived") return null;
  const run = await database
    .selectFrom("runs")
    .selectAll()
    .where("threadId", "=", threadId)
    .orderBy("runOrdinal", "asc")
    .limit(1)
    .executeTakeFirst();
  if (!run || !(await threadExecutionIsAvailableToUser(database, threadId, run.requestedBy)))
    return null;
  const firstAuthored =
    thread.titleSource === "provisional" || thread.iconSource === "provisional"
      ? await database
          .selectFrom("messages")
          .leftJoin("threadInputs", "threadInputs.messageId", "messages.id")
          .selectAll("messages")
          .where("messages.threadId", "=", thread.id)
          .where((eb) =>
            eb.or([
              eb("threadInputs.state", "is", null),
              eb("threadInputs.state", "not in", ["cancelled"]),
            ]),
          )
          .where("kind", "=", "input")
          .where(sql<boolean>`author->>'kind' in ('human', 'agent', 'trigger', 'watch')`)
          .orderBy("messages.sequence", "asc")
          .limit(1)
          .executeTakeFirst()
      : undefined;
  const firstContent = firstAuthored ? messagesFromRows([firstAuthored])[0]!.content : [];
  // A file alone has no request to name. Labels accompany the authored text,
  // without exposing a place's address or a file's contents to the titler.
  const hasText = firstContent.some((part) => part.type === "text" && part.text.trim().length > 0);
  const titleText = hasText
    ? firstContent
        .flatMap((part) =>
          part.type === "text"
            ? [part.text]
            : part.type === "artifact"
              ? [part.name]
              : isPlaceContentPart(part)
                ? [placeContentLabel(part)]
                : [],
        )
        .join("\n")
        .trim()
    : "";
  const request = titleText
    .slice(0, surrogateSafeCut(titleText, threadTitleRequestMaxLength))
    .trimEnd();
  if (!request || !firstAuthored) return null;
  return {
    threadId,
    sourceMessageId: firstAuthored.id,
    principalId: run.actorPrincipalId,
    requestedBy: run.requestedBy,
    environmentId: run.environmentId,
    harnessInstanceId: run.harnessInstanceId,
    modelSelection: run.modelSelection,
    request,
    icon: thread.iconSource === "provisional",
  };
}
export async function listThreadNamingCandidates(
  database: Kysely<DatabaseSchema>,
  limit = 100,
  after?: ThreadId,
) {
  return database
    .selectFrom("threads")
    .select("id")
    .where((eb) =>
      eb.or([eb("titleSource", "=", "provisional"), eb("iconSource", "=", "provisional")]),
    )
    .where("status", "!=", "archived")
    .where("id", "in", database.selectFrom("runs").select("threadId"))
    .$if(after !== undefined, (query) => query.where("id", ">", after!))
    .orderBy("id", "asc")
    .limit(Math.min(100, Math.max(1, limit)))
    .execute();
}
