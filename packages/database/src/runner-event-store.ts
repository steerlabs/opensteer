import { AsyncLocalStorage } from "node:async_hooks";
import {
  askedByItsAgent,
  bringsAnswer,
  runLiveAssignment,
  toldWithNote,
} from "./work-predicates.js";
import { lockRunProjectionRows } from "./run-projection-locks.js";
import { redactToolArgumentsForStorage } from "@opensteer/protocol/command-table";
import { outsideName } from "@opensteer/shared/outsideName";
import { executionDate } from "./personal-transaction.js";
import {
  projectThreadState,
  publishRunQueue,
  publishThreadSummary,
  replyPreview,
  writeThreadSummary,
} from "./thread-status.js";
import { recordTaskList } from "./task-list-store.js";
import { refreshRequestState } from "./request-persistence.js";
import {
  commitPersonalMutation,
  commitReportsInTurn,
  wakeExecutionCommands,
  wakeTriggerSchedules,
  wakeWatches,
  type PersonalMutation,
} from "./personal-mutation.js";
import {
  acceptPersonalRunnerStatement,
  admitReportsTogether,
  recordReceipts,
  recordReceiptsTogether,
  type ReportsInOneCommit,
} from "./personal-runner-receipts.js";
import { beginPersonalRunFinish, readFinishChildren } from "./personal-run-state.js";
import { completePersonalToolCall, startPersonalToolCall } from "./personal-tool-calls.js";
import {
  publishExecutionInput,
  publishTranscriptRun,
  recordExecutionRunChange,
  writeExecutionItem,
} from "./execution-changes.js";
import {
  describeTranscriptMessage,
  toolCallId,
  transcriptIdentity,
  transcriptPreview,
} from "./transcript-store.js";
import {
  completeRunReplacement,
  prepareRunReplacement,
  recoverLostRunTransaction,
  recoverPreStartBrokenSessionTransaction,
} from "./run-recovery.js";
import { moveTranscriptMessageToTail, syncTranscriptMessage } from "./message-visibility.js";
import { clearThreadStartHold, confirmThreadUnconfirmedStop } from "./execution-recovery.js";
import { sqlPayloadFlag, wakeParkedSteersIfAny } from "./steer-delivery.js";
import {
  contentSaysSomething,
  harnessSessionBrokenFailureCode,
  isPlaceContentPart,
  runTerminationUnprovenCode,
} from "@opensteer/core";
import { storableJson } from "./storable-json.js";
import { isRecord } from "@opensteer/shared/isRecord";
export { storableText } from "./storable-json.js";
import { isConstraintViolation } from "./connection.js";
import { type RunRow, type DatabaseSchema } from "./schema.js";
import {
  type PendingAgentEventV2 as PendingAgentEvent,
  PendingAgentEventV2Schema,
  reportsWithOthers,
  runTakesEvent,
} from "@opensteer/protocol";
import {
  type EnvironmentId,
  type RunnerId,
  type RunId,
  type ThreadId,
  OpensteerError,
  MessageAuthorSchema,
  ReplyTargetSchema,
  type IntegrationCallSubject,
  IntegrationCallSubjectSchema,
  runBackgroundMaxMs,
  utf8Prefix,
} from "@opensteer/core";
import { type Transaction, sql, type Kysely, type Selectable } from "kysely";
import { type ChannelLinks, systemPrincipalId, jsonValue } from "./store-primitives.js";
import { messageFromRow } from "./thread-row-mappers.js";
import {
  finalizeRunTransaction,
  drainRunFinish,
  settleFinishChildren,
} from "./run-finalization.js";
import { usageLimitFailureOnHostClock } from "./usage-limit-recovery-store.js";
import {
  runAssignmentAcceptsWork,
  assignmentActivityEventsForRun,
  settleAssignmentAfterRun,
} from "./assignment-store.js";
import { requestInsert } from "./request-store.js";
import { enqueueChannelConversationStatus, enqueueChannelReply } from "./channel-deliveries.js";
import { executionBindingHolds, refuseExecutionBinding } from "./execution-authority.js";
import { runAnswers, undeliveredRunAnswers } from "./run-reply.js";
import { tellTurnReply } from "./person-message-store.js";
import {
  revokeRunGrants,
  runHasActiveGrant,
  runMakesWayForMove,
  runWasStopped,
  type RevokedRunGrant,
} from "./run-grants.js";
import { deliverConversationInputsInTransaction } from "./thread-inbox.js";
import {
  completeExecutionNode,
  requireRunNode,
  startExecutionNode,
  updateExecutionNode,
} from "./execution-nodes.js";
import {
  markAttemptStarted,
  recordAttemptUsage,
  supersedeCurrentAttempt,
  type RunnerStatementAttempt,
} from "./run-attempts.js";
function assertRunnerEventTransition(
  run: Pick<
    RunRow,
    "harnessInstanceId" | "nextRunnerOrdinal" | "requestedBy" | "status" | "maintenance"
  >,
  event: PendingAgentEvent,
): void {
  if (run.maintenance && (event.type.startsWith("request.") || event.type.startsWith("tool.")))
    throw new OpensteerError({
      code: "conflict",
      message: "Compaction cannot request interaction or use tools",
    });
  if (event.ordinal !== run.nextRunnerOrdinal) {
    throw new OpensteerError({
      code: "conflict",
      message: `Runner event ordinal ${event.ordinal} is out of sequence; expected ${run.nextRunnerOrdinal}`,
    });
  }
  if (
    event.type === "request.opened" &&
    (event.data.request.originatingRunId !== event.runId ||
      event.data.request.requestedBy !== run.requestedBy)
  ) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Harness Request does not match the Run's authority binding",
    });
  }
  const valid =
    runTakesEvent(run.status, event.type) &&
    (event.type !== "run.status" ||
      event.data.status === "running" ||
      event.data.status === "waiting");
  if (!valid) {
    throw new OpensteerError({
      code: "conflict",
      message: `Runner event ${event.type} is invalid while the Run is ${run.status}`,
    });
  }
}
type StatementThread = Awaited<ReturnType<typeof lockStatementThread>>;

/** lockThreadRow, reading only what recording a report uses of the locked task: most use nothing. */
async function lockStatementThread(tx: Transaction<DatabaseSchema>, threadId: ThreadId) {
  return statementThreads(tx)
    .where("threads.id", "=", threadId)
    .executeTakeFirstOrThrow(
      () => new OpensteerError({ code: "not_found", message: "Task not found" }),
    );
}

function statementThreads(tx: Transaction<DatabaseSchema>) {
  return tx
    .selectFrom("threads")
    .select((eb) => [
      "threads.nextMessageSequence",
      // What a started Run's waiting messages are handed over with (`InputDeliveryThread`).
      "threads.id",
      "threads.environmentId",
      "threads.inputQueuePaused",
      "threads.status",
      "threads.purpose",
      "threads.originConnectionId",
      "threads.harnessInstanceId",
      "threads.accessMode",
      "threads.modelSelection",
      "threads.chat",
      eb
        .selectFrom("principals")
        .select("displayName")
        .where("id", "=", systemPrincipalId)
        .where("kind", "=", "system")
        .as("assistantName"),
    ])
    .where("threads.removedAt", "is", null)
    .forNoKeyUpdate("threads");
}

async function publishRunnerMessage(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  row: Selectable<DatabaseSchema["messages"]>,
  attempt: RunnerStatementAttempt,
) {
  const message = messageFromRow(row);
  const { published, visible, isTurnStart, view, refs, messageText } = describeTranscriptMessage({
    ...message,
    edited: false,
    admittedSeed: false,
    seedInRun: false,
    assigned: false,
    direct: row.addressedToUserId !== null,
    phase: row.phase,
  });
  if (published !== row.published)
    await tx.updateTable("messages").set({ published }).where("id", "=", row.id).execute();
  const reply = message.kind === "assistant" && contentSaysSomething(message.content);
  // One task update takes the message's sequence, its transcript position and the last reply,
  // and publishes the task when the reply changed it.
  const changes = {
    nextMessageSequence: sql<string>`next_message_sequence + 1`,
    updatedAt: new Date(),
    ...(visible
      ? {
          nextTranscriptPosition: sql<string>`next_transcript_position + 1`,
          revision: mutation.sequence,
        }
      : {}),
    ...(reply
      ? { lastReplyMessageId: message.id, lastReplyPreview: replyPreview(message.content) }
      : {}),
  };
  const thread = reply
    ? await writeThreadSummary(tx, row.threadId, changes)
    : await tx
        .updateTable("threads")
        .set(changes)
        .where("id", "=", row.threadId)
        .returning("nextTranscriptPosition")
        .executeTakeFirstOrThrow();
  await writeExecutionItem(
    tx,
    mutation,
    {
      id: row.id,
      kind: "message",
      messageId: row.id,
      createdAt: row.createdAt,
      threadId: row.threadId,
      runId: row.runId,
      attemptId: attempt.id,
      nodeId: null,
      visible,
      isTurnStart,
      view,
      refs,
    },
    { position: visible ? thread.nextTranscriptPosition : null },
    undefined,
    messageText,
  );
}

async function applyEventProjection(
  transaction: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  event: PendingAgentEvent,
  links: ChannelLinks,
  attempt: RunnerStatementAttempt,
  run: RunRow,
  thread: StatementThread,
  /** When it happened by this Host's clock. */
  at: Date,
  currentAttemptId: RunnerStatementAttempt["id"] | undefined,
  integration?: IntegrationCallSubject,
): Promise<{ duplicateRunUsage: boolean; revokedGrants: readonly RevokedRunGrant[] }> {
  let duplicateRunUsage = false;
  let revokedGrants: readonly RevokedRunGrant[] = [];
  const close = (itemId: string, nodeId: import("@opensteer/core").ExecutionNodeId | null = null) =>
    mutation.react({
      type: "liveClosed",
      itemId,
      runId: event.runId,
      threadId: event.threadId,
      attemptId: attempt.id,
      bindingGeneration: event.bindingGeneration,
      nodeId,
      afterSequence: mutation.sequence,
    });
  if (event.type === "assistant.message") {
    if (event.data.content.some(isPlaceContentPart)) {
      throw new OpensteerError({
        code: "bad_request",
        message:
          "An assistant reply cannot attach place references. Forward selected places through delegation.",
      });
    }
    if (!event.runId) {
      throw new OpensteerError({
        code: "conflict",
        message: "Assistant message has no Run",
      });
    }
  }
  // A reply that says nothing stays in the Runner journal, where it still ends
  // its live text, but never becomes a message.
  if (
    event.type === "assistant.message" &&
    event.runId &&
    contentSaysSomething(event.data.content)
  ) {
    // A Run's actor is its authority principal, not the assistant's identity.
    const messageRow = await transaction
      .insertInto("messages")
      .values({
        actorPrincipalId: run.actorPrincipalId,
        author: jsonValue(
          MessageAuthorSchema.parse({
            displayName: thread.assistantName,
            kind: "agent",
            runId: event.runId,
            threadId: run.threadId,
          }),
        ),
        createdAt: new Date(),
        content: jsonValue(event.data.content),
        id: event.data.messageId,
        kind: "assistant",
        ...(event.data.phase ? { phase: event.data.phase } : {}),
        published: true,
        runId: event.runId,
        sequence: thread.nextMessageSequence,
        threadId: event.threadId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await publishRunnerMessage(transaction, mutation, messageRow, attempt);
  }
  if (event.type === "voice.heard") {
    if (!event.runId)
      throw new OpensteerError({
        code: "conflict",
        message: "A voice call's words have no Run",
      });
    const call = await transaction
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .innerJoin("principals", "principals.id", "runs.actorPrincipalId")
      .select([
        "runs.actorPrincipalId",
        "runs.requestedBy",
        "threads.nextMessageSequence",
        "principals.displayName",
      ])
      .where("runs.id", "=", event.runId)
      .where("runs.voiceSessionId", "is not", null)
      .forNoKeyUpdate("threads")
      .executeTakeFirstOrThrow();
    const messageRow = await transaction
      .insertInto("messages")
      .values({
        actorPrincipalId: call.actorPrincipalId,
        author: jsonValue(
          MessageAuthorSchema.parse({
            displayName: call.displayName,
            kind: "human",
            principalId: call.actorPrincipalId,
            userId: call.requestedBy,
          }),
        ),
        content: jsonValue([
          {
            text: event.data.text,
            type: "text",
          },
        ]),
        id: event.data.messageId,
        kind: "input",
        published: true,
        runId: event.runId,
        sequence: call.nextMessageSequence,
        threadId: event.threadId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await publishRunnerMessage(transaction, mutation, messageRow, attempt);
  }
  const now = new Date(event.emittedAt);

  switch (event.type) {
    case "request.cancelled": {
      if (event.runId)
        await lockRunProjectionRows(transaction, {
          threadIds: [event.threadId],
          runIds: [event.runId],
          requestIds: [event.data.requestId],
        });
      const pendingRequest = await transaction
        .selectFrom("requests")
        .select(["id", "responseCommandId"])
        .where("id", "=", event.data.requestId)
        .where("originatingThreadId", "=", event.threadId)
        .where("originatingRunId", "=", event.runId)
        .where("mode", "=", "live")
        .where("status", "=", "pending")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!pendingRequest) break;
      if (pendingRequest.responseCommandId) {
        const responseCommand = await transaction
          .selectFrom("commands")
          .select("status")
          .where("id", "=", pendingRequest.responseCommandId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        // A committed Runner acknowledgement is the only proof that the user
        // response won. Otherwise the provider's ordered cancellation wins and
        // terminalizes the reserved command with the Request.
        if (responseCommand?.status === "succeeded") break;
        await transaction
          .updateTable("commands")
          .set({
            lastError: jsonValue({
              message: "The provider cancelled this Request",
            }),
            status: "failed",
            updatedAt: now,
          })
          .where("id", "=", pendingRequest.responseCommandId)
          .where("status", "in", ["pending", "dispatched", "unknown"])
          .execute();
      }
      const cancelled = await transaction
        .updateTable("requests")
        .set({
          cancellationReason: event.data.reason,
          resolvedAt: now,
          resolvedBy: null,
          responseCommandId: null,
          status: "cancelled",
        })
        .where("id", "=", event.data.requestId)
        .where("originatingThreadId", "=", event.threadId)
        .where("originatingRunId", "=", event.runId)
        .where("mode", "=", "live")
        .where("status", "=", "pending")
        .returningAll()
        .executeTakeFirst();
      if (!cancelled) break;
      await refreshRequestState(transaction, cancelled.id);
      const anotherLiveRequest = event.runId
        ? await transaction
            .selectFrom("requests")
            .select("id")
            .where("originatingRunId", "=", event.runId)
            .where("mode", "=", "live")
            .where("status", "=", "pending")
            .executeTakeFirst()
        : null;
      const resumedStatus = anotherLiveRequest ? "waiting" : "running";
      if (event.runId) {
        await transaction
          .updateTable("runs")
          .set({
            status: resumedStatus,
          })
          .where("id", "=", event.runId)
          .where("status", "in", ["running", "waiting"])
          .execute();
        if (resumedStatus === "running") {
          const handed = await deliverConversationInputsInTransaction(transaction, event.runId);
          revokedGrants = handed.revokedGrants;
          await wakeParkedSteersIfAny(transaction, event.runId);
        }
      }
      break;
    }
    case "message.injected":
      await transaction
        .selectFrom("commands")
        .select("id")
        .where("id", "in", (query) =>
          query
            .selectFrom("threadInputs")
            .select("steerCommandId")
            .where("messageId", "=", event.data.messageId)
            .where("runId", "=", event.runId)
            .where("steerCommandId", "is not", null),
        )
        .orderBy("id", "asc")
        .forNoKeyUpdate()
        .execute();
      const injected = await transaction
        .updateTable("threadInputs")
        .set({
          deliveredAt: now,
          state: "delivered",
          updatedAt: now,
        })
        .where("messageId", "=", event.data.messageId)
        .where("runId", "=", event.runId)
        .where("state", "in", ["claimed", "unknown"])
        .returningAll()
        .executeTakeFirst();
      if (injected?.steerCommandId) {
        await transaction
          .updateTable("commands")
          .set({
            status: "succeeded",
            updatedAt: now,
          })
          .where("id", "=", injected.steerCommandId)
          .where("status", "in", ["pending", "dispatched", "unknown"])
          .execute();
      }
      if (injected) {
        // The current turn keeps its settings. Only a confirmed handoff changes the next turn.
        if (injected.execution) {
          const { harnessInstanceId, modelSelection } = injected.execution;
          const changed = await transaction
            .updateTable("threads")
            .set({ modelSelection: jsonValue(modelSelection), updatedAt: now })
            .where("id", "=", event.threadId)
            .where("harnessInstanceId", "=", harnessInstanceId)
            .where(
              sql<boolean>`model_selection->>'providerId' = ${modelSelection.providerId} and model_selection->>'modelId' = ${modelSelection.modelId}`,
            )
            .where("modelSelection", "!=", jsonValue(modelSelection))
            .executeTakeFirst();
          if (changed.numUpdatedRows) await publishThreadSummary(transaction, event.threadId);
        }
        // If the running attempt committed durable items (such as flushed pre-steer
        // reasoning/prose or a tool call) between claim and injection, move the
        // steered message behind them so it stands where the agent took it.
        const placed = await transaction
          .selectFrom("transcriptItems")
          .select("position")
          .where("id", "=", injected.messageId)
          .where("visible", "=", true)
          .executeTakeFirst();
        const trailing =
          placed?.position != null
            ? await transaction
                .selectFrom("transcriptItems")
                .select("id")
                .where("runId", "=", event.runId)
                .where("attemptId", "=", attempt.id)
                .where("visible", "=", true)
                .where("position", ">", placed.position)
                .limit(1)
                .executeTakeFirst()
            : undefined;
        if (trailing) {
          await moveTranscriptMessageToTail(
            transaction,
            injected.threadId,
            injected.messageId,
            event.runId,
          );
        }
        await publishExecutionInput(transaction, injected);
      }
      break;
    case "run.started":
      if (event.runId)
        await lockRunProjectionRows(transaction, {
          threadIds: [event.threadId],
          runIds: [event.runId],
        });
      if (run.providerSessionId) {
        await transaction
          .updateTable("providerSessions")
          .set({
            status: "running",
            updatedAt: now,
          })
          .where("id", "=", run.providerSessionId)
          .where("active", "=", true)
          .where("bindingGeneration", "=", event.bindingGeneration)
          .execute();
      }
      if (event.runId) {
        await transaction
          .updateTable("runs")
          .set({
            // A Run that waited for another has started: the wait is over.
            startHoldReason: null,
            startedAt: sql`coalesce(started_at, ${now})`,
            status: "running",
          })
          .where("id", "=", event.runId)
          .execute();
        // The attempt's start delivers its fixed batch: a first attempt's
        // claimed work (including any steers batched into `run.execute`), or
        // the non-deferred messages a restart was started with.
        const fixedBatch = await transaction
          .selectFrom("threadInputs")
          .innerJoin("messages", "messages.id", "threadInputs.messageId")
          .leftJoin("commands", "commands.id", "threadInputs.steerCommandId")
          .select([
            "threadInputs.messageId",
            "threadInputs.steerCommandId",
            "commands.type as commandType",
          ])
          .where("threadInputs.runId", "=", event.runId)
          .where((expression) =>
            expression.or([
              expression("threadInputs.steerCommandId", "is", null),
              expression.and([
                expression("commands.type", "=", "run.restart"),
                sqlPayloadFlag("commands", "deferred", false),
              ]),
              expression.and([
                expression("commands.type", "=", "run.steer"),
                sqlPayloadFlag("commands", "batchedInExecute", true),
              ]),
            ]),
          )
          .where("threadInputs.state", "=", "claimed")
          .orderBy("messages.sequence", "asc")
          .execute();
        const batchedCommandIds = fixedBatch
          .filter((entry) => entry.commandType === "run.steer" && entry.steerCommandId !== null)
          .map((entry) => entry.steerCommandId!)
          .sort();
        if (batchedCommandIds.length > 0) {
          await transaction
            .updateTable("commands")
            .set({
              status: "succeeded",
              updatedAt: now,
            })
            .where("id", "in", batchedCommandIds)
            .where("status", "=", "pending")
            .execute();
        }
        // Check both deferred restarts and parked standalone steers in one commands query.
        const pendingControls = await transaction
          .selectFrom("commands")
          .leftJoin("threadInputs", "threadInputs.steerCommandId", "commands.id")
          .select(["commands.id", "commands.type", "commands.payload"])
          .where("commands.runId", "=", event.runId)
          .where("commands.status", "=", "pending")
          .where((expression) =>
            expression.or([
              expression.and([
                expression("commands.type", "=", "run.restart"),
                expression("threadInputs.state", "=", "claimed"),
                sqlPayloadFlag("commands", "deferred", true),
              ]),
              expression.and([
                expression("commands.type", "=", "run.steer"),
                sqlPayloadFlag("commands", "batchedInExecute", false),
              ]),
            ]),
          )
          .orderBy("commands.createdAt", "asc")
          .orderBy("commands.id", "asc")
          .execute();
        const deferredRestarts = pendingControls.filter((row) => row.type === "run.restart");
        const hasParkedSteers = pendingControls.some((row) => row.type === "run.steer");
        let activateDeferredRestart = false;
        if (
          deferredRestarts.length > 0 &&
          !(await runWasStopped(transaction, event.runId)) &&
          (await runHasActiveGrant(transaction, event.runId))
        ) {
          activateDeferredRestart = true;
          for (const [index, deferred] of deferredRestarts.entries()) {
            const { deferred: _cleared, ...rest } = deferred.payload as Readonly<
              Record<string, unknown>
            >;
            await transaction
              .updateTable("commands")
              .set({
                payload: jsonValue({
                  ...rest,
                  bindingGeneration: event.bindingGeneration,
                }),
                status: index === 0 ? "pending" : "succeeded",
                updatedAt: now,
              })
              .where("id", "=", deferred.id)
              .where("status", "=", "pending")
              .execute();
          }
          await wakeExecutionCommands(transaction);
        } else if (hasParkedSteers) {
          await wakeExecutionCommands(transaction);
        }
        const deliveredRows =
          fixedBatch.length === 0
            ? []
            : await transaction
                .updateTable("threadInputs")
                .set({
                  deliveredAt: now,
                  state: "delivered",
                  updatedAt: now,
                })
                .where(
                  "messageId",
                  "in",
                  fixedBatch.map(({ messageId }) => messageId),
                )
                .where("state", "=", "claimed")
                .returningAll()
                .execute();
        // lockRunProjectionRows above already locked every claimed thread_inputs row and its message.
        if (activateDeferredRestart) {
          await transaction
            .selectFrom("runAttempts")
            .select("id")
            .where("runId", "=", event.runId)
            .where("endedAt", "is", null)
            .orderBy("id")
            .forNoKeyUpdate()
            .execute();
          await markAttemptStarted(transaction, event.runId, event.bindingGeneration);
          await supersedeCurrentAttempt(transaction, event.runId);
        } else if (attempt.firstEventAt === null) {
          await transaction
            .updateTable("runAttempts")
            .set({ firstEventAt: new Date() })
            .where("id", "=", attempt.id)
            .where("firstEventAt", "is", null)
            .execute();
        }
        // What the person wrote while the engine was starting is the started
        // turn's to take now.
        const handed = await deliverConversationInputsInTransaction(
          transaction,
          event.runId,
          false,
          {
            run: {
              ...run,
              startHoldReason: null,
              startedAt: run.startedAt ?? now,
              status: "running",
            },
            thread,
          },
        );
        const deferredRevoked = activateDeferredRestart
          ? await revokeRunGrants(transaction, [event.runId], "superseded")
          : [];
        revokedGrants = [...handed.revokedGrants, ...deferredRevoked];
        const deliveredById = new Map(deliveredRows.map((row) => [row.messageId, row]));
        // commitRunnerEvent projects thread state immediately after applyEventProjection for run.started.
        for (const { messageId } of fixedBatch) {
          const row = deliveredById.get(messageId);
          if (!row) continue;
          await publishExecutionInput(transaction, row, { skipProject: true });
        }
      }

      break;
    case "run.status":
      const liveRequest =
        event.runId && event.data.status === "running"
          ? await transaction
              .selectFrom("requests")
              .select("id")
              .where("originatingRunId", "=", event.runId)
              .where("mode", "=", "live")
              .where("status", "=", "pending")
              .executeTakeFirst()
          : null;
      const projectedStatus = liveRequest ? "waiting" : event.data.status;
      if (event.runId) {
        await transaction
          .updateTable("runs")
          .set({
            status: projectedStatus,
          })
          .where("id", "=", event.runId)
          .execute();
        if (projectedStatus === "running" && run.status !== "running") {
          await wakeParkedSteersIfAny(transaction, event.runId);
        }
      }

      break;
    case "request.opened":
      if (
        event.data.request.originatingThreadId !== event.threadId ||
        event.data.request.originatingRunId !== event.runId ||
        event.data.request.mode !== "live"
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "Harness Request scope is invalid",
        });
      }
      if (event.data.request.originatingNodeId) {
        await requireRunNode(
          transaction,
          event.runId,
          event.data.request.originatingNodeId,
          attempt.id,
        );
      }
      // The Runner's event stream must keep moving, so an ask from a stopped
      // Run or task is recorded and cancelled at once instead of refused.
      const accepted =
        !event.runId ||
        ((await runHasActiveGrant(transaction, event.runId)) &&
          (await runAssignmentAcceptsWork(transaction, event.runId)));
      const request = event.data.request;
      const presentation =
        request.kind === "harness.approval"
          ? {
              ...request.presentation,
              title: outsideName(request.presentation.title, 240) || "Approval required",
            }
          : request.presentation;
      await transaction
        .insertInto("requests")
        .values(requestInsert({ ...request, presentation }))
        .executeTakeFirstOrThrow();
      if (!accepted) {
        await transaction
          .updateTable("requests")
          .set({ status: "cancelled", cancellationReason: "source-closed", resolvedAt: now })
          .where("id", "=", event.data.request.id)
          .execute();
        await refreshRequestState(transaction, event.data.request.id);
        break;
      }
      await refreshRequestState(transaction, event.data.request.id);
      if (event.runId) {
        await transaction
          .updateTable("runs")
          .set({
            status: "waiting",
          })
          .where("id", "=", event.runId)
          .execute();
        // The Request insert above is this transaction's unique key, so the
        // notice is written exactly once per Request rather than once per
        // delivery attempt of the event that opened it.
        const waiting = await transaction
          .selectFrom("runs")
          .select("replyTarget")
          .where("id", "=", event.runId)
          .executeTakeFirst();
        const replyTarget = waiting?.replyTarget
          ? ReplyTargetSchema.parse(waiting.replyTarget)
          : null;
        if (replyTarget?.kind === "channel") {
          await enqueueChannelConversationStatus(transaction, {
            conversationId: replyTarget.conversationId,
            // One line and a link: what is asked, and every answer, stay in Opensteer.
            text: `Waiting for an answer: ${links.threadUrl(event.threadId)}`,
          });
        }
      }
      break;
    case "run.phase":
      await projectRunPhase(transaction, mutation, event, links, run, thread);
      break;
    case "node.started":
      if (event.data.parentNodeId)
        await requireRunNode(transaction, event.runId, event.data.parentNodeId, attempt.id);
      await startExecutionNode(transaction, {
        attemptId: attempt.id,
        node: event.data,
        runId: event.runId,
        startedAt: now,
      });
      break;
    case "node.updated":
      await requireRunNode(transaction, event.runId, event.data.nodeId, attempt.id);
      if (event.data.parentNodeId)
        await requireRunNode(transaction, event.runId, event.data.parentNodeId, attempt.id);
      await updateExecutionNode(transaction, event.runId, event.data);
      break;
    case "node.completed":
      await requireRunNode(transaction, event.runId, event.data.nodeId, attempt.id);
      await completeExecutionNode(transaction, {
        completion: event.data,
        endedAt: now,
        runId: event.runId,
      });
      break;
    case "assistant.message":
      close(event.data.messageId);
      break;
    case "assistant.message.phase": {
      // Promote-only to `final_answer`; never demote and never bump `messages.revision`.
      if (event.data.phase === "final_answer" && event.runId) {
        const updated = await transaction
          .updateTable("messages")
          .set({ phase: "final_answer" })
          .where("id", "=", event.data.messageId)
          .where("runId", "=", event.runId)
          .where("threadId", "=", event.threadId)
          .where("kind", "=", "assistant")
          .where("addressedToUserId", "is", null)
          .where(sql<boolean>`phase is distinct from 'final_answer'`)
          .returning("id")
          .executeTakeFirst();
        if (updated) {
          await syncTranscriptMessage(transaction, updated.id);
        }
      }
      break;
    }
    case "tool.started":
    case "tool.completed": {
      if (event.data.nodeId)
        await requireRunNode(transaction, event.runId, event.data.nodeId, attempt.id);
      const key = {
        runId: event.runId,
        threadId: event.threadId,
        attemptId: attempt.id,
        bindingGeneration: event.bindingGeneration,
        nodeId: event.data.nodeId ?? null,
        callId: event.data.callId,
        origin: "runner" as const,
      };
      if (event.type === "tool.started") {
        await startPersonalToolCall(
          transaction,
          mutation,
          {
            ...key,
            tool: event.data.tool,
            arguments: redactToolArgumentsForStorage(event.data.arguments, event.data.tool),
            at,
            ...(integration ? { integration } : {}),
            ...(event.data.provisional ? { provisional: true } : {}),
          },
          { run, currentAttemptId },
        );
      } else {
        const { call, completed } = await completePersonalToolCall(
          transaction,
          mutation,
          {
            ...key,
            output: event.data.output,
            isError: event.data.isError,
            outcome: event.data.outcome,
            at,
          },
          { run, currentAttemptId },
        );
        // A subagent's list is its own; the task shows its agent's.
        if (completed && call.step.kind === "plan" && !call.nodeId && !event.data.isError)
          await recordTaskList(transaction, call);
      }
      break;
    }
    case "node.message":
    case "reasoning.completed": {
      const nodeId = event.data.nodeId ?? null;
      if (nodeId) await requireRunNode(transaction, event.runId, nodeId, attempt.id);
      const reasoning = event.type === "reasoning.completed";
      const id = reasoning
        ? transcriptIdentity(
            "reasoning",
            event.runId,
            attempt.id,
            event.bindingGeneration,
            nodeId,
            event.data.blockId,
          )
        : transcriptIdentity("node-message", event.runId, event.ordinal);
      const body = utf8Prefix(event.data.text, 480 * 1024);
      await writeExecutionItem(transaction, mutation, {
        id,
        kind: reasoning ? "reasoning" : "node-message",
        createdAt: now,
        threadId: event.threadId,
        runId: event.runId,
        attemptId: attempt.id,
        nodeId,
        visible: true,
        isTurnStart: false,
        body,
        view: transcriptPreview({ preview: body }),
        ...(reasoning
          ? { blockId: event.data.blockId, bindingGeneration: event.bindingGeneration }
          : {}),
      });
      close(id, nodeId);
      break;
    }
    case "run.context-measured": {
      const { bindingGeneration, ordinal, runId: sourceRunId } = event;
      if (run.providerSessionId && !run.maintenance) {
        // Only a newer measurement replaces the one there.
        const { numUpdatedRows } = await transaction
          .updateTable("providerSessions")
          .set({
            contextSnapshot: {
              ...event.data,
              sourceRunId,
              bindingGeneration,
              ordinal,
              sequence: mutation.sequence,
            },
          })
          .where("id", "=", run.providerSessionId)
          .where(
            sql<boolean>`(context_snapshot is null
              or ((context_snapshot->>'bindingGeneration')::int, (context_snapshot->>'ordinal')::int)
                < (${bindingGeneration}::int, ${ordinal}::int))`,
          )
          .executeTakeFirst();
        // It shows only where the task is open, and those readers take it in their own cut.
        if (numUpdatedRows) mutation.derivedChanged(`thread:${event.threadId}`);
      }
      break;
    }
    case "run.compaction": {
      if (event.data.status === "created") {
        const run = await transaction
          .selectFrom("runs")
          .select("providerSessionId")
          .where("id", "=", event.runId)
          .executeTakeFirstOrThrow();
        if (run.providerSessionId)
          await transaction
            .updateTable("providerSessions")
            .set({ contextSnapshot: null })
            .where("id", "=", run.providerSessionId)
            .execute();
      }
      break;
    }
    case "run.retry": {
      if (event.runId) {
        const activeRetry = event.data.status === "retrying" ? jsonValue(event.data) : null;
        await transaction
          .updateTable("runs")
          .set({ providerRetry: activeRetry })
          .where("id", "=", event.runId)
          .execute();
        await publishTranscriptRun(transaction, mutation, event.runId);
      }
      break;
    }
    case "run.usage":
      if (event.runId) {
        // The Run row is already held FOR NO KEY UPDATE by the caller, so the
        // write is the whole conflict check: it lands only while this attempt
        // has no usage recorded yet.
        duplicateRunUsage = !(await recordAttemptUsage(transaction, {
          attemptId: attempt.id,
          runId: event.runId,
          usage: event.data,
        }));
      }
      break;
    default:
      break;
  }
  return {
    duplicateRunUsage,
    revokedGrants,
  };
}

/**
 * A turn ended with background work still running, or another turn began in
 * the same Run. A channel, and the person who waits in a chat, hear each turn's
 * reply when that turn ends, once, rather than only when the Run does. Entering
 * `background` — or receiving a coalesced `background` activity checkpoint while
 * already in `background` — sets a fresh inactivity deadline
 * (`runBackgroundMaxMs` from now); returning to an active foreground turn
 * (`turn`) clears it.
 */
async function projectRunPhase(
  transaction: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  event: Extract<
    PendingAgentEvent,
    {
      readonly type: "run.phase";
    }
  >,
  links: ChannelLinks,
  run: Pick<
    RunRow,
    | "assignmentId"
    | "backgroundHoldsCompletion"
    | "personWaited"
    | "phase"
    | "replyTarget"
    | "requestedBy"
    | "threadId"
    | "turnReplyMessageId"
  >,
  thread: Pick<StatementThread, "chat">,
): Promise<void> {
  const background = event.data.phase === "background";
  const phaseChanged = event.data.phase !== run.phase;
  const holdsCompletion = background
    ? (event.data.holdsCompletion ?? (phaseChanged || run.backgroundHoldsCompletion))
    : run.backgroundHoldsCompletion;
  const completionChanged = holdsCompletion !== run.backgroundHoldsCompletion;
  const now = executionDate(transaction);
  const replyTarget = run.replyTarget ? ReplyTargetSchema.parse(run.replyTarget) : null;
  const inChat = replyTarget === null && thread.chat;
  const answers =
    background && (inChat || replyTarget?.kind === "channel")
      ? await runAnswers(transaction, {
          id: event.runId,
          threadId: run.threadId,
        })
      : [];
  const terminal = answers.at(-1) ?? null;
  const pendingReplies =
    answers.length > 0
      ? await undeliveredRunAnswers(transaction, answers, run.turnReplyMessageId)
      : [];
  const advanceTurnReply = terminal !== null && terminal.id !== run.turnReplyMessageId;
  await transaction
    .updateTable("runs")
    .set({
      ...(phaseChanged ? { phase: event.data.phase } : {}),
      ...(completionChanged ? { backgroundHoldsCompletion: holdsCompletion } : {}),
      backgroundDeadlineAt: background ? new Date(now.getTime() + runBackgroundMaxMs) : null,
      ...(advanceTurnReply
        ? {
            turnReplyMessageId: terminal.id,
          }
        : {}),
    })
    .where("id", "=", event.runId)
    .execute();
  const wakingAssignment =
    run.assignmentId && background && phaseChanged
      ? await transaction
          .selectFrom("delegations")
          .select("id")
          .where("id", "=", run.assignmentId)
          .where("resultRunId", "=", event.runId)
          .where(runLiveAssignment())
          .executeTakeFirst()
      : undefined;
  if (wakingAssignment)
    await lockRunProjectionRows(transaction, {
      runIds: [event.runId],
      threadIds: [run.threadId],
    });
  if (run.assignmentId && background && !holdsCompletion && (phaseChanged || completionChanged)) {
    await settleAssignmentAfterRun(transaction, {
      assignmentId: run.assignmentId,
      failureSummary: null,
      finishedAt: now,
      run: { id: event.runId, threadId: run.threadId },
      status: "completed",
    });
  }
  if (pendingReplies.length > 0 && replyTarget?.kind === "channel") {
    for (const reply of pendingReplies) {
      await enqueueChannelReply(transaction, {
        content: reply.content,
        conversationId: replyTarget.conversationId,
        links,
        messageId: reply.id,
        threadId: run.threadId,
      });
    }
  }
  // What a chat's own Run said while nobody waited is passed over: a message that joins it is not
  // answered with that.
  if (pendingReplies.length > 0 && inChat && run.personWaited)
    await tellTurnReply(
      transaction,
      mutation,
      pendingReplies.map(({ id }) => id),
      {
        threadId: run.threadId,
        runId: event.runId,
        addressedToUserId: run.requestedBy,
        at: now,
      },
    );
  if (wakingAssignment)
    await deliverConversationInputsInTransaction(transaction, event.runId, true);
  if (completionChanged) mutation.ownWorkChanged(run.threadId);
  if (phaseChanged || completionChanged) {
    await projectThreadState(transaction, run.threadId, new Date(event.emittedAt));
    await recordExecutionRunChange(transaction, mutation, {
      runId: event.runId,
      threadId: run.threadId,
      transition: background ? "background" : "foreground",
    });
  }
}

interface RunnerEventInput {
  readonly environmentId: EnvironmentId;
  readonly event: PendingAgentEvent;
  readonly integration?: IntegrationCallSubject;
  readonly verifiedContainment?: boolean;
  readonly runnerBootId: string;
  readonly runnerId: RunnerId;
}

/** The report ends its Run's finish, which takes commits of its own (`drainRunFinish`). */
class FinishingRun extends Error {}

interface EventsInOneCommit extends ReportsInOneCommit {
  readonly events: readonly PendingAgentEvent[];
  /** Lost answers of all these reports are released once, before the first one locks the task. */
  answersReleased?: true;
  thread?: StatementThread;
  /** The attempt they were all made under, locked and found current. */
  currentAttemptId?: RunnerStatementAttempt["id"];
  rowsLocked?: true;
  /** When the Runner said the newest of them. */
  readonly newestAt: number;
}

/**
 * Locks the rows these reports write, of all their Runs, each kind once and in the declared order.
 * Locked as each report comes, the rows of a later one would follow rows that rank behind them.
 */
async function lockReportedRows(
  tx: Transaction<DatabaseSchema>,
  reports: readonly {
    readonly together: EventsInOneCommit;
    readonly run: RunRow;
    readonly attempt: RunnerStatementAttempt;
  }[],
) {
  const tools = reports.flatMap(({ together, run, attempt }) =>
    together.events.flatMap((event) =>
      event.type === "tool.started" || event.type === "tool.completed"
        ? [{ event, run, attempt }]
        : [],
    ),
  );
  const sessionIds = reports.flatMap(({ together, run }) =>
    run.providerSessionId && together.events.some(({ type }) => type === "run.context-measured")
      ? [run.providerSessionId]
      : [],
  );
  if (sessionIds.length)
    await tx
      .selectFrom("providerSessions")
      .select("id")
      .where(sql<boolean>`id = any(${sessionIds}::text[])`)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  const nodeIds = [
    ...new Set(tools.flatMap(({ event }) => (event.data.nodeId ? [event.data.nodeId] : []))),
  ];
  if (nodeIds.length)
    await tx
      .selectFrom("executionNodes")
      .select("id")
      .where(sql<boolean>`id = any(${nodeIds}::text[])`)
      .where(sql<boolean>`run_id = any(${reports.map(({ run }) => run.id)}::text[])`)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  const current = await tx
    .selectFrom("runAttempts")
    .select("id")
    .where(sql<boolean>`id = any(${reports.map(({ attempt }) => attempt.id)}::text[])`)
    .where("status", "=", "current")
    .where("endedAt", "is", null)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const currentIds = new Set(current.map(({ id }) => id));
  const callIds = new Set(
    tools.map(({ event: { data, bindingGeneration }, run, attempt }) =>
      toolCallId({
        runId: run.id,
        attemptId: attempt.id,
        bindingGeneration,
        nodeId: data.nodeId ?? null,
        callId: data.callId,
      }),
    ),
  );
  if (callIds.size)
    await tx
      .selectFrom("toolCalls")
      .select("id")
      .where(sql<boolean>`id = any(${[...callIds]}::text[])`)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  for (const { together, attempt } of reports) {
    if (currentIds.has(attempt.id)) together.currentAttemptId = attempt.id;
    together.rowsLocked = true;
  }
}

/** How a tool's output calls a Request pending: as JSON, or as JSON in the text of a result. */
const pendingInOutput = String.raw`status\\*"\s*:\s*\\*"pending`;

/**
 * An engine reports a call as failed that was to bring an answer, although the answer had left this
 * Home: the line between them broke. The answer is not delivered then. The next call that asks the
 * same gets it, or it comes as a message once the Run is over.
 */
async function releaseLostAnswers(
  tx: Transaction<DatabaseSchema>,
  runId: RunId,
  events: readonly PendingAgentEvent[],
) {
  const failed = events.flatMap((event) =>
    event.type === "tool.completed" && event.data.isError ? [event.data.callId] : [],
  );
  if (failed.length === 0) return;
  // A call that began and failed while its computer could not report has no row yet.
  const begun = (name: string, argument: string) =>
    events.flatMap((event) => {
      if (event.type !== "tool.started" || !isRecord(event.data.arguments)) return [];
      const { callId, tool, arguments: given } = event.data;
      const value = given[argument];
      return tool.namespace === "opensteer" && tool.name === name && typeof value === "string"
        ? [{ failed: failed.includes(callId), value }]
        : [];
    });
  const asked = begun("ask_person", "title");
  const values = (calls: typeof asked) =>
    calls.flatMap((call) => (call.failed ? [call.value] : []));
  const titles = values(asked);
  const reads = values(begun("opensteer_request_read", "requestId"));
  const lost = await tx
    .selectFrom("requestContinuations")
    .innerJoin("requests", "requests.id", "requestContinuations.requestId")
    .select("requestContinuations.requestId")
    .where("requests.originatingRunId", "=", runId)
    .where(askedByItsAgent(asked.map(({ value }) => value)))
    .where("requestContinuations.status", "=", "delivered")
    .where(
      sql<boolean>`(requests.presentation->>'title' = any(${titles})
        or exists (select 1 from unnest(${reads}::text[]) read(given)
          where position(requests.id in read.given) > 0)
        or exists (select 1 from tool_calls lost where lost.run_id = ${runId}
          and lost.call_id = any(${failed}) and ${bringsAnswer()}))`,
    )
    .where(({ not }) =>
      not(toldWithNote(sql.ref("requests.id"), sql.ref("requests.originatingRunId"))),
    )
    // Asked twice in the same words, and one of them came through. One that came back before the
    // person had answered names the Request, too, and calls it pending.
    .where(
      sql<boolean>`not exists (select 1 from tool_calls heard where heard.run_id = ${runId}
        and heard.status = 'completed' and not heard.is_error
        and position(requests.id in heard.output::text) > 0
        and heard.output::text !~ ${pendingInOutput})`,
    )
    .orderBy("requestContinuations.requestId")
    .forNoKeyUpdate("requestContinuations")
    .execute();
  for (const { requestId } of lost)
    await tx
      .updateTable("requestContinuations")
      .set({ status: "waiting", attemptedAt: null, updatedAt: new Date() })
      .where("requestId", "=", requestId)
      .execute();
}

type RunnerEventResult = Awaited<ReturnType<typeof commitRunnerEvent>>;

/** What one Run reported, waiting for its turn at the row and then for its answer. */
interface WaitingReports {
  readonly inputs: readonly RunnerEventInput[];
  readonly bytes: number;
  /**
   * A tool failed. That can settle more than the call itself, and lock rows that rank before the
   * task's, which the Runs beside it have locked already.
   */
  readonly onlyAlone: boolean;
  readonly links: ChannelLinks;
  readonly executionNow: () => number;
  readonly answer: PromiseWithResolvers<readonly RunnerEventResult[]>;
  /** Runs in the context they were handed in: whoever gives up, gives up only its own. */
  readonly asHandedIn: <Result>(action: () => Result) => Result;
}
/** The reports nobody has taken along yet, oldest first. */
const waitingReports = new WeakMap<Kysely<DatabaseSchema>, Set<WaitingReports>>();
/** Bound the work each shared commit can add before the next writer gets a turn. */
const maxReportsOfSeveralRuns = 8;
/** What one Run reports must not push the changes of the others out of the feed. */
const maxBytesOfSeveralRuns = 128 * 1_024;

/**
 * What one Run reported while an earlier write was under way, in one commit: all of it is recorded
 * or none is. The caller hands each in alone after a failure, so only the one at fault is refused.
 *
 * With many agents at work, reports of other Runs wait at the row as well. Whoever gets it writes
 * those too, in the same commit. Never wait for more reports to fill a group. If that
 * commit fails, each Run's reports go alone.
 */
export async function commitRunnerEvents(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  inputs: readonly RunnerEventInput[],
  executionNow: () => number = Date.now,
): Promise<readonly RunnerEventResult[]> {
  if (!inputs.length || !inputs.every(({ event }) => reportsWithOthers(event.type)))
    throw new Error("Only a Run's reports can be recorded together");
  let waiting = waitingReports.get(database);
  if (!waiting) waitingReports.set(database, (waiting = new Set()));
  const own: WaitingReports = {
    inputs,
    bytes: Buffer.byteLength(JSON.stringify(inputs)),
    onlyAlone: inputs.some(({ event }) => event.type === "tool.completed" && event.data.isError),
    links,
    executionNow,
    answer: Promise.withResolvers(),
    asHandedIn: AsyncLocalStorage.snapshot(),
  };
  waiting.add(own);
  void recordInTurn(database, waiting, own);
  return own.answer.promise;
}

async function recordInTurn(
  database: Kysely<DatabaseSchema>,
  waiting: Set<WaitingReports>,
  own: WaitingReports,
) {
  const { inputs } = own;
  let taken: readonly WaitingReports[] | undefined;
  try {
    const answers = await commitReportsInTurn(
      database,
      () => !waiting.has(own),
      (tx, mutation, aPersonIsWaiting) => {
        // After a conflict the commit is made again, of the same reports.
        taken ??= takeWaiting(waiting, own, aPersonIsWaiting);
        return recordTogether(tx, mutation, taken);
      },
    );
    for (const one of taken ?? []) {
      const answer = answers?.get(one);
      if (answer) one.answer.resolve(answer);
      else void one.asHandedIn(() => recordAlone(database, one));
    }
  } catch (error) {
    if (!taken) {
      // It never got the row. Unless another turn has taken these reports, they fail with it.
      if (waiting.delete(own)) own.answer.reject(error);
    } else if (taken.length === 1 && !(error instanceof FinishingRun && inputs.length === 1))
      own.answer.reject(error);
    else for (const one of taken) void one.asHandedIn(() => recordAlone(database, one));
  }
}

/**
 * The reports for this commit, its own first. While a person waits for the row, nobody takes others
 * along; nor does a turn whose own reports are written already, for the others have theirs to come.
 */
function takeWaiting(
  waiting: Set<WaitingReports>,
  own: WaitingReports,
  aPersonIsWaiting: boolean,
): readonly WaitingReports[] {
  if (!waiting.delete(own)) return [];
  const taken = [own];
  if (aPersonIsWaiting || own.onlyAlone) return taken;
  let reports = own.inputs.length;
  let { bytes } = own;
  // Each Run and each task once: what a commit has written is not in the rows it read before.
  const runs = new Set<string>(identities(own.inputs));
  for (const next of waiting) {
    if (reports >= maxReportsOfSeveralRuns) break;
    if (next.onlyAlone || reports + next.inputs.length > maxReportsOfSeveralRuns) continue;
    const ids = identities(next.inputs);
    if (ids.some((id) => runs.has(id))) continue;
    if (bytes + next.bytes > maxBytesOfSeveralRuns) continue;
    waiting.delete(next);
    taken.push(next);
    reports += next.inputs.length;
    bytes += next.bytes;
    for (const id of ids) runs.add(id);
  }
  return taken;
}

function identities(inputs: readonly RunnerEventInput[]): readonly string[] {
  return inputs.flatMap(({ event }) => [event.runId, event.threadId]);
}

/** After a commit with others failed, or could not take it: judged for what it says itself. */
async function recordAlone(database: Kysely<DatabaseSchema>, one: WaitingReports) {
  const { inputs, links, executionNow, answer } = one;
  const [input, ...more] = inputs;
  try {
    answer.resolve(
      more.length
        ? await commitPersonalMutation(
            database,
            (tx, mutation) => recordOneRun(tx, mutation, one),
            undefined,
            "run-report",
          )
        : [await commitRunnerEvent(database, links, input!, executionNow)],
    );
  } catch (error) {
    answer.reject(error);
  }
}

/** Those it answers are recorded with this commit; the others need one of their own. */
async function recordTogether(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  taken: readonly WaitingReports[],
): Promise<ReadonlyMap<WaitingReports, readonly RunnerEventResult[]>> {
  const [only, ...others] = taken;
  if (!only) return new Map();
  if (!others.length) return new Map([[only, await recordOneRun(tx, mutation, only)]]);

  const first = ({ inputs: [input] }: WaitingReports) => ({
    ...input!.event,
    runnerId: input!.runnerId,
    runnerBootId: input!.runnerBootId,
  });
  const admitted = await admitReportsTogether(tx, taken.map(first), mutation.state.now.getTime());
  const threads = admitted.size
    ? await statementThreads(tx)
        .select("threads.nextTranscriptPosition")
        .where(
          sql<boolean>`threads.id = any(${[...admitted.values()].map(({ run }) => run.threadId)}::text[])`,
        )
        .orderBy("threads.id")
        .execute()
    : [];
  const reports = taken.flatMap((one) => {
    const context = admitted.get(first(one).runId);
    const thread = threads.find(({ id }) => id === context?.run.threadId);
    return context && thread
      ? [{ one, together: { ...togetherOf(one), admitted: context, thread }, ...context }]
      : [];
  });
  if (!reports.length) return new Map();
  await lockReportedRows(tx, reports);
  // Assistant messages take their place together with the message sequence and last reply.
  // Leave the whole task on that path if one is interleaved with tools or reasoning.
  for (const { together } of reports) {
    if (!together.events.some((event) => event.type === "assistant.message"))
      mutation.holdTranscriptPosition(together.thread.id, together.thread.nextTranscriptPosition);
  }
  const answers = new Map<WaitingReports, readonly RunnerEventResult[]>();
  for (const { one, together } of reports) answers.set(one, await recordReports(tx, one, together));
  await mutation.writeTranscriptPositions(tx);
  const receipts = reports.map(({ together }) => together.receipts);
  if (!(await recordReceiptsTogether(tx, mutation, receipts)))
    throw new Error("Runner ordinal changed before receipt");
  return answers;
}

async function recordOneRun(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  one: WaitingReports,
): Promise<readonly RunnerEventResult[]> {
  const [input, ...more] = one.inputs;
  if (!more.length) return [await commitRunnerEvent(tx, one.links, input!, one.executionNow)];
  const together = togetherOf(one);
  const results = await recordReports(tx, one, together);
  if (!(await recordReceipts(tx, mutation, together.receipts, true)))
    throw new Error("Runner ordinal changed before receipt");
  return results;
}

function togetherOf({ inputs }: WaitingReports): EventsInOneCommit {
  return {
    events: inputs.map(({ event }) => event),
    receipts: [],
    newestAt: Math.max(...inputs.map(({ event }) => Date.parse(event.emittedAt))),
  };
}

async function recordReports(
  tx: Transaction<DatabaseSchema>,
  { inputs, links, executionNow }: WaitingReports,
  together: EventsInOneCommit,
) {
  const results: RunnerEventResult[] = [];
  for (const input of inputs)
    results.push(await commitRunnerEvent(tx, links, input, executionNow, together));
  return results;
}

export async function commitRunnerEvent(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: RunnerEventInput,
  executionNow: () => number = Date.now,
  together?: EventsInOneCommit,
): Promise<{
  readonly throughOrdinal: number;
  readonly replayed: boolean;
  readonly duplicateRunUsage: boolean;
  readonly revokedGrants: readonly RevokedRunGrant[];
}> {
  const event = storableJson(PendingAgentEventV2Schema.parse(input.event));
  if (event.environmentId !== input.environmentId)
    throw new OpensteerError({ code: "forbidden", message: "Runner event environment mismatch" });
  if (input.integration && event.type !== "tool.started")
    throw new Error("Only tool.started reports can have an integration subject");
  const integration = input.integration && IntegrationCallSubjectSchema.parse(input.integration);
  // A later boot has no journal ordinal for an earlier boot's stop.
  // Accept only proof for the exact outstanding attempt, never a new
  // journal entry or an event against a live or replacement binding.
  if (input.verifiedContainment && event.type === "run.interrupted" && event.ordinal === 0) {
    const pending = await database
      .selectFrom("runAttempts as attempt")
      .innerJoin("runs", "runs.id", "attempt.runId")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select("runs.failure")
      .where("runs.id", "=", event.runId)
      .where("runs.environmentId", "=", input.environmentId)
      .where("runs.threadId", "=", event.threadId)
      .where("threads.unconfirmedStopRunId", "=", event.runId)
      .where("runs.status", "=", "failed")
      .where("runs.bindingGeneration", "=", event.bindingGeneration)
      .where("attempt.bindingGeneration", "=", event.bindingGeneration)
      .where("attempt.runnerId", "=", input.runnerId)
      .where("attempt.runnerBootId", "!=", input.runnerBootId)
      .where("attempt.status", "=", "current")
      .executeTakeFirst();
    if (pending?.failure?.code === runTerminationUnprovenCode) {
      await confirmThreadUnconfirmedStop(database, event.threadId, event.runId);
      return {
        throughOrdinal: event.ordinal,
        replayed: false,
        duplicateRunUsage: false,
        revokedGrants: [],
      };
    }
  }
  const terminalReceipt =
    event.type === "run.completed" ||
    (event.type === "run.failed" && event.data.code !== runTerminationUnprovenCode) ||
    event.type === "run.interrupted";
  let connectionId: string | null = null;
  const recordTerminalEvidence = async () => {
    if (!terminalReceipt || !connectionId) return;
    await database
      .updateTable("runAttempts")
      .set({
        terminalEvidenceAt: new Date(),
        contactLostAt: input.verifiedContainment ? null : new Date(),
      })
      .where("runId", "=", event.runId)
      .where("bindingGeneration", "=", event.bindingGeneration)
      .where("runnerId", "=", input.runnerId)
      .where("runnerBootId", "=", input.runnerBootId)
      .where((eb) => eb.or([eb("connectionId", "=", connectionId), eb("connectionId", "is", null)]))
      .where("terminalEvidenceAt", "is", null)
      .execute();
  };
  let duplicateRunUsage = false;
  let revokedGrants: readonly RevokedRunGrant[] = [];
  let clearHeldThreadId: ThreadId | null = null;
  const statement = { ...event, runnerId: input.runnerId, runnerBootId: input.runnerBootId };
  const runAccept = (tx: Transaction<DatabaseSchema>, mutation: PersonalMutation) =>
    acceptPersonalRunnerStatement(
      tx,
      mutation,
      statement,
      async (digest, event, authority, { run, attempt, ...context }) => {
        // Late confirmation from the Runner that an unproven stop has now settled:
        // move the Run from failed/execution_termination_unproven to interrupted
        // with stopConfirmedAt, lift any previous-stop-unconfirmed hold on queued
        // Runs, and clear the failed task status. Never becomes completed.
        if (
          input.verifiedContainment !== false &&
          run.status === "failed" &&
          run.failure?.code === runTerminationUnprovenCode &&
          event.type === "run.interrupted"
        ) {
          const confirmedAt = mutation.state.now;
          clearHeldThreadId = run.threadId;
          await lockStatementThread(tx, event.threadId);
          await lockRunProjectionRows(tx, {
            threadIds: [run.threadId],
            runIds: [run.id],
          });
          await tx
            .updateTable("runs")
            .set({
              status: "interrupted",
              failure: null,
              completedAt: confirmedAt,
              stopConfirmedAt: confirmedAt,
              revision: mutation.sequence,
            })
            .where("id", "=", run.id)
            .executeTakeFirstOrThrow();
          await tx
            .updateTable("threads")
            .set({ unconfirmedStopRunId: null })
            .where("id", "=", run.threadId)
            .where("unconfirmedStopRunId", "=", run.id)
            .execute();
          if (run.providerSessionId) {
            await tx
              .updateTable("providerSessions")
              .set({
                status: "ready",
                updatedAt: confirmedAt,
              })
              .where("id", "=", run.providerSessionId)
              .where("status", "=", "broken")
              .execute();
          }
          await tx
            .updateTable("runAttempts")
            .set({
              outcome: "interrupted",
              endedAt: confirmedAt,
              terminalEvidenceAt: confirmedAt,
              contactLostAt: null,
            })
            .where("runId", "=", run.id)
            .where("bindingGeneration", "=", event.bindingGeneration)
            .execute();
          mutation.ownWorkChanged(run.threadId);
          await projectThreadState(tx, run.threadId, confirmedAt, true);
          await publishTranscriptRun(tx, mutation, run.id);
          await publishRunQueue(tx, run.threadId);
          await wakeTriggerSchedules(tx);
          await wakeWatches(tx, run.environmentId);
          return "applied";
        }
        const lostExecution = event.type === "run.interrupted" && event.data.cause === "lease-lost";
        if (
          !executionBindingHolds(
            context.binding,
            {
              bindingGeneration: event.bindingGeneration,
              environmentId: input.environmentId,
              requestedBy: run.requestedBy,
              runId: run.id,
              runnerBootId: input.runnerBootId,
              runnerId: input.runnerId,
              threadId: run.threadId,
              ...(lostExecution ? { lostExecution } : {}),
            },
            executionNow(),
          ) ||
          (!lostExecution && !context.threadAdmitted)
        )
          refuseExecutionBinding();
        // Before the task is locked, for all that is recorded with this report.
        if (!together?.answersReleased)
          await releaseLostAnswers(tx, run.id, together?.events ?? [event]);
        if (together) together.answersReleased = true;
        const thread = together?.thread ?? (await lockStatementThread(tx, event.threadId));
        // Stopped only to switch computers: it ended here, and goes on like a lost one.
        const forMove =
          event.type === "run.interrupted" &&
          !event.data.cause &&
          (await runMakesWayForMove(tx, run.id));
        if (lostExecution || forMove) {
          assertRunnerEventTransition(run, event);
          const recovery = await recoverLostRunTransaction(tx, {
            failure: {
              code: "execution_binding_expired",
              message: "The Runner stopped renewing this Run's execution binding",
              retryable: false,
              status: "failed",
            },
            forMove,
            links,
            // This boot reports it, and refuses a task whose engine it has not seen end.
            mayStillRun: false,
            now: mutation.state.now,
            runId: run.id,
            statement: {
              ordinal: event.ordinal,
              runnerId: input.runnerId,
              runnerBootId: input.runnerBootId,
              digest: digest.toString("hex"),
            },
          });
          revokedGrants = recovery.revokedGrants;
          return "applied";
        }
        const terminal =
          event.type === "run.completed" ||
          event.type === "run.failed" ||
          event.type === "run.interrupted";
        // A restart waiting to interrupt this binding can still lose to its final reply,
        // and must keep reasoning flushed while winding down so live text hands off to
        // durable history instead of vanishing when its streams close.
        const flushedFromLiveAttempt =
          (event.type === "assistant.message" ||
            event.type === "assistant.message.phase" ||
            event.type === "reasoning.completed") &&
          attempt.endedAt === null;
        if (
          authority.kind === "superseded" &&
          ((!terminal && !flushedFromLiveAttempt) ||
            (event.type === "run.interrupted" && !(await runWasStopped(tx, run.id))))
        ) {
          if (event.type === "run.interrupted") {
            const scope = { attemptId: attempt.id, bindingGeneration: event.bindingGeneration };
            const children = await readFinishChildren(tx, run.id, scope);
            const statement = {
              ordinal: event.ordinal,
              runnerId: input.runnerId,
              runnerBootId: input.runnerBootId,
              digest: digest.toString("hex"),
            };
            if (children.hasMore) {
              await beginPersonalRunFinish(tx, mutation, {
                runId: run.id,
                intent: {
                  ...scope,
                  mode: "steer",
                  outcome: "interrupted",
                  completedAt: event.emittedAt,
                  replyMessageId: null,
                  statement,
                },
              });
              await recordExecutionRunChange(tx, mutation, {
                runId: run.id,
                threadId: run.threadId,
                transition: "finishing",
              });
            } else {
              const replacement = await prepareRunReplacement(tx, run, attempt.id, "steer");
              if (replacement === "refused") {
                await finalizeRunTransaction(tx, {
                  completedAt: mutation.state.now,
                  links,
                  source: "runner",
                  queuedInputCancellation: "seed-input",
                  runId: run.id,
                  status: "interrupted",
                  interruptedCause: "lease-lost",
                  statement,
                  attemptId: attempt.id,
                });
                return "applied";
              }
              await lockRunProjectionRows(tx, {
                threadIds: [run.threadId],
                runIds: [run.id],
              });
              await settleFinishChildren(
                tx,
                mutation,
                run.id,
                { completedAt: new Date(event.emittedAt), source: "runner" },
                children,
              );
              await completeRunReplacement(
                tx,
                mutation,
                run,
                replacement,
                new Date(event.emittedAt),
              );
              mutation.react({
                type: "runFinished",
                attemptOnly: true,
                ...scope,
                runId: run.id,
                threadId: run.threadId,
                outcome: "interrupted",
              });
            }
            return "applied";
          }
          if (event.type === "run.usage")
            duplicateRunUsage = !(await recordAttemptUsage(tx, {
              attemptId: attempt.id,
              runId: run.id,
              usage: event.data,
            }));
          return "absorbed";
        }
        assertRunnerEventTransition(run, event);
        if (terminal) {
          if (
            event.type === "run.failed" &&
            event.data.code === harnessSessionBrokenFailureCode &&
            run.status === "starting" &&
            (await recoverPreStartBrokenSessionTransaction(tx, mutation, {
              attempt,
              bindingGeneration: event.bindingGeneration,
              failure: event.data,
              now: mutation.state.now,
              run,
            }))
          ) {
            return "applied";
          }
          if (event.type === "run.completed" && event.data.nativeTurnId)
            await tx
              .updateTable("runs")
              .set({ nativeTurnId: event.data.nativeTurnId })
              .where("id", "=", run.id)
              .execute();
          await finalizeRunTransaction(tx, {
            completedAt: mutation.state.now,
            links,
            source: "runner",
            queuedInputCancellation: "seed-input",
            runId: run.id,
            status:
              event.type === "run.completed"
                ? "completed"
                : event.type === "run.failed"
                  ? "failed"
                  : "interrupted",
            ...(event.type === "run.failed"
              ? {
                  failure: usageLimitFailureOnHostClock(
                    event.data,
                    event.emittedAt,
                    mutation.state.now,
                  ),
                }
              : {}),
            ...(event.type === "run.interrupted" && event.data.cause
              ? { interruptedCause: event.data.cause }
              : {}),
            statement: {
              ordinal: event.ordinal,
              runnerId: input.runnerId,
              runnerBootId: input.runnerBootId,
              digest: digest.toString("hex"),
            },
            attemptId: attempt.id,
          });
          return "applied";
        }
        if (together && !together.rowsLocked)
          await lockReportedRows(tx, [{ together, run, attempt }]);
        const projection = await applyEventProjection(
          tx,
          mutation,
          event,
          links,
          attempt,
          run,
          thread,
          // Reports that waited together keep the time between them.
          new Date(
            mutation.state.now.getTime() -
              (together ? together.newestAt - Date.parse(event.emittedAt) : 0),
          ),
          together?.currentAttemptId,
          integration,
        );
        // A message took the task's next sequence, so the task is read again after one.
        if (together) {
          if (event.type === "assistant.message") delete together.thread;
          else together.thread = thread;
        }
        duplicateRunUsage = projection.duplicateRunUsage;
        revokedGrants = projection.revokedGrants;
        // While a Run waits in the background phase, every non-terminal durable progress event
        // pushes its inactivity deadline forward (reusing the already-held Run row lock).
        // `run.phase` sets or clears the deadline in `projectRunPhase`; `run.started` on a
        // recovery attempt does not extend silence until real work lands.
        if (
          run.phase === "background" &&
          event.type !== "run.phase" &&
          event.type !== "run.started"
        ) {
          const freshDeadline = new Date(executionDate(tx).getTime() + runBackgroundMaxMs);
          await tx
            .updateTable("runs")
            .set({ backgroundDeadlineAt: freshDeadline })
            .where("id", "=", run.id)
            .where((eb) =>
              eb.or([
                eb("backgroundDeadlineAt", "is", null),
                eb("backgroundDeadlineAt", "<", new Date(freshDeadline.getTime() - 60_000)),
              ]),
            )
            .execute();
        }
        const transition =
          event.type === "run.started"
            ? "started"
            : event.type === "run.status" ||
                event.type === "request.opened" ||
                event.type === "request.cancelled"
              ? "status"
              : null;
        if (transition) {
          // The Run change below publishes the Run queue with the Run's new revision.
          await projectThreadState(tx, run.threadId, new Date(event.emittedAt));
          await recordExecutionRunChange(tx, mutation, {
            runId: run.id,
            threadId: run.threadId,
            transition,
          });
          if (run.assignmentId) await assignmentActivityEventsForRun(tx, run.id);
        }
        if (event.type === "run.compaction" || event.type === "run.retry")
          await publishThreadSummary(tx, run.threadId);
        return "applied";
      },
      {
        now: executionNow(),
        onRunLoaded: (run) => {
          connectionId = run.connectionId;
        },
        allowExpiredLease: event.type === "run.interrupted" && event.data.cause === "lease-lost",
        verifiedContainment: input.verifiedContainment,
        together,
      },
    );
  const accept = () => commitPersonalMutation(database, runAccept, undefined, "run-report");
  try {
    let result = await accept();
    if ("finishing" in result) {
      // The finish is commits of its own, never part of this one.
      if (database.isTransaction) throw new FinishingRun("The Run is finishing");
      await drainRunFinish(database, links, event.runId);
      result = await accept();
      if ("finishing" in result) throw new Error("Run finish did not commit its Runner receipt");
    }
    if (clearHeldThreadId) {
      await clearThreadStartHold(database, clearHeldThreadId);
    }
    await recordTerminalEvidence();
    return { ...result, duplicateRunUsage, revokedGrants };
  } catch (error) {
    // A former binding can prove that it stopped without changing the current Run.
    await recordTerminalEvidence();
    if (!isConstraintViolation(error)) throw error;
    throw new OpensteerError({
      code: "conflict",
      message: `Runner ${event.type} event conflicts with what the Host recorded`,
      retryable: false,
    });
  }
}
