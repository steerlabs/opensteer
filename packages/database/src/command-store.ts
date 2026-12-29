import { cancelStoppedDispatch, firingMayRun, firingStopped } from "./firing-policy.js";
import { PersonalRevisionSchema } from "@opensteer/protocol/resources";
import { assignmentWasCancelled, lineageExecutionStanding } from "./execution-authority.js";
import { assertRequestRevision, refreshRequestState } from "./request-persistence.js";
import {
  commitPersonalMutation,
  markOwnWorkChanged,
  wakeExecutionCommands,
} from "./personal-mutation.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  ConnectionWaiting,
  assertPersonMayContinue,
  assertRequestOriginMayContinue,
  homeWorkHeld,
  homeWorkHeldAtClaim,
} from "./resource-access.js";
import { environmentAgentsOff, taskFollowsMainComputer } from "./device-store.js";
import { failNodeStop } from "./node-control.js";
import { storableJson } from "./storable-json.js";
import {
  assertThreadCaller,
  callerAuthoritySource,
  lockThreadCaller,
  type ThreadCallerAuthority,
} from "./thread-caller.js";
import { recordPersonWaited } from "./run-visibility.js";
import { taskQuestionCause, taskQuestionNoticeIsPending } from "./task-question-notices.js";
import {
  AgentRequestResponderSchema,
  assertAgentRequestAnswer,
  assertAgentRequestTarget,
} from "./request-agent-response.js";
import type { z } from "zod";
import { readRequestSettlementActor, requestSettlementActor } from "./request-settlement.js";
import { lockRunProjectionRows } from "./run-projection-locks.js";
import "./connection.js";
import {
  moveStopAuthority,
  revokeRunGrants,
  runHasActiveGrant,
  runWasStopped,
  type RevokedRunGrant,
  agentsHeldStop,
} from "./run-grants.js";
import {
  attemptForBinding,
  pendingReplacementAttempt,
  runAccount,
  type RunAttemptRow,
} from "./run-attempts.js";
import {
  type CommandRow,
  type DatabaseSchema,
  type PendingCommandRow,
  type RunRow,
  type ThreadRow,
} from "./schema.js";
import {
  type UserId,
  type RunId,
  type ThreadId,
  type TriggerId,
  type RequestId,
  type RequestResponse,
  OpensteerError,
  nonTerminalRunStatuses,
  type Request,
  RequestIdSchema,
  RequestSettlementProvenanceSchema,
  RequestAgentAnswererSchema,
  UserIdSchema,
  RequestResponseSchema,
  hasSecretRequestFields,
  agentGrantAllowsTasks,
  requestFormAnswersProblem,
  requestOptionDeclines,
  createId,
  type EnvironmentId,
  type Message,
  type MessageOrigin,
  type Run,
  programsHeld,
} from "@opensteer/core";
import { type InsertObject, type Transaction, sql, type Kysely } from "kysely";
import { companyOf } from "./company.js";
import {
  firingStopped as agentFiringStopped,
  connectionEnded,
  connectionWaits,
} from "./connection-liveness.js";
import {
  jsonValue,
  threadExecutionIsAvailableToUser,
  lockThreadRow,
  type ChannelLinks,
  requireBoundedIdentity,
  lockCommandIdempotency,
  findCommandByIdempotency,
  idempotencyConflict,
  principalIdForUser,
  returnRunToQueue,
  safeError,
} from "./store-primitives.js";
import {
  claimConversationBatch,
  claimRunInputBatch,
  deliverConversationInputsInTransaction,
  restartBatchCapacity,
  settleSteer,
  settleStoppedConversationInputs,
} from "./thread-inbox.js";
import {
  isBatchedExecuteSteerPayload,
  isDeferredRestartPayload,
  sqlDispatchableRunRestart,
  sqlDispatchableRunSteer,
  sqlPayloadFlag,
  wakeParkedSteersIfAny,
} from "./steer-delivery.js";
import { publishThreadQueues } from "./personal-queue-view.js";
import {
  publishExecutionInput,
  recordExecutionRunChange,
  updateExecutionThread,
} from "./execution-changes.js";
import { assignmentActivityEventsForRun } from "./assignment-store.js";
import { cancelPending, requestFromRow } from "./request-store.js";
import { messageFromRow, messageOriginFromRow, runFromRow } from "./thread-row-mappers.js";
import { isDeepStrictEqual } from "node:util";
import {
  drainRunFinish,
  endStoppedUnconfirmedRun,
  finalizeRunTransaction,
} from "./run-finalization.js";
import {
  chatEndedMessage,
  connectionIsWaiting,
  executionEnvironmentAdmitted,
  liveAgentConnection,
  meetsConnectionFloor,
  sendEligible,
} from "./resource-access.js";
import { projectThreadState } from "./thread-status.js";
import { lockLineageConnection } from "./thread-caller.js";
import { senderUnlinkedFailure } from "./bridge-admission.js";
import { chatSenderMaySpeak } from "./thread-inbox.js";

export type RunnerControlInput =
  | {
      readonly idempotencyKey: string;
      readonly requestedBy: UserId;
      readonly runId: RunId;
      readonly threadId: ThreadId;
      readonly type: "run.interrupt";
      readonly keepQueueRunning?: true;
      /** Opensteer switches computers: the Run ends here and goes on, at the other one. */
      readonly forMove?: true;
      readonly expectedBindingGeneration?: number | null;
      readonly stop?: { readonly id: CommandRow["id"]; readonly bootId: string };
      readonly authority?: ThreadCallerAuthority;
      /** The teammate whose ask this task answers withdrew it; no one here stopped it. */
      readonly teamCancel?: { readonly teamId: string; readonly requestId: string };
      /** Why the company ends it: the Run ends as failed, with this for the person to read. */
      readonly companyStop?: string | undefined;
    }
  | {
      readonly idempotencyKey: string;
      readonly requestId: RequestId;
      readonly expectedRevision: string;
      readonly settlementSessionId?: string;
      readonly agentResponder?: z.infer<typeof AgentRequestResponderSchema>;
      readonly requestedBy: UserId;
      readonly response: RequestResponse;
      readonly sealedResponse: {
        readonly envelope: Buffer;
        readonly keyVersion: number;
        readonly requestFingerprint: string;
      };
      readonly runId: RunId;
      readonly threadId: ThreadId;
      readonly type: "request.respond";
    };
export interface ClaimedCommand {
  readonly blocked?: undefined;
  readonly command: CommandRow;

  /**
   * A durable command that lost execution authority is claimed only so the
   * coordinator can terminalize it without ever handing it to a Runner.
   */
  readonly terminalFailure?: string;
  /** External sender revocation cancels that input, not other people sharing its authority. */
  readonly terminalFailureInput?: "seed-input";
}
export interface BlockedCommandClaim {
  readonly blocked: "firing-ahead";
  readonly triggerId: TriggerId;
}
async function claimObservedCommand(
  transaction: Transaction<DatabaseSchema>,
  observed: Pick<
    CommandRow,
    "environmentId" | "id" | "payload" | "requestedBy" | "runId" | "threadId" | "type"
  > & { readonly connectionId: string | null },
  dispatcherId: string,
): Promise<ClaimedCommand | BlockedCommandClaim | null> {
  if (
    (observed.type === "run.steer" && isBatchedExecuteSteerPayload(observed.payload)) ||
    (observed.type === "run.restart" && isDeferredRestartPayload(observed.payload))
  ) {
    return null;
  }
  const lineage =
    observed.type === "run.execute" || observed.type === "run.steer" ? observed.connectionId : null;
  await lockLineageConnection(transaction, lineage);
  // A tick enqueued before its chat was paused, listed before the pause: held at its claim, as a
  // queued Run is, and listed again when the chat is back.
  // AA2 / Y11 / T10: Enforce one firing at a time (and FIFO webhook order) here at trigger claim,
  // never on the shared listPendingCommands dispatch query.
  let triggerAuthorityLost = false;
  if (observed.type === "trigger.execute") {
    const { held } = await transaction
      .selectNoFrom(firingHeld(transaction, observed.id).as("held"))
      .executeTakeFirstOrThrow();
    if (held) return null;
    const candidate = await transaction
      .selectFrom("triggerOccurrences")
      .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
      .select([
        "triggerOccurrences.createdAt",
        "triggerOccurrences.id",
        "triggerOccurrences.triggerId",
        "triggers.anchorThreadId",
        "triggers.createdBy",
        "triggers.originConnectionId",
      ])
      .where("triggerOccurrences.commandId", "=", observed.id)
      .executeTakeFirst();
    if (candidate) {
      // Lock the anchor `threads` row (`FOR SHARE`, rank 186) before `triggers` (187)
      // and check standing + anchor unconfirmed-stop hold in one statement.
      const standing = await lineageExecutionStanding(
        transaction,
        {
          threadId: candidate.anchorThreadId,
          userId: candidate.createdBy,
          agentConnectionId: candidate.originConnectionId,
        },
        { lockAnchor: true },
      );
      if (standing.kind === "waiting" || standing.kind === "held") return null;
      if (standing.kind === "lost") {
        triggerAuthorityLost = true;
      } else {
        await transaction
          .selectFrom("triggers")
          .select("id")
          .where("id", "=", candidate.triggerId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        const blocker = await transaction
          .selectFrom("triggerOccurrences")
          .select("id")
          .where("triggerId", "=", candidate.triggerId)
          .where("id", "!=", candidate.id)
          .where((eb) =>
            eb.or([
              eb("status", "=", "running"),
              eb.and([
                eb("status", "=", "pending"),
                sql<boolean>`(created_at, id) < (${candidate.createdAt}, ${candidate.id})`,
              ]),
            ]),
          )
          .limit(1)
          .executeTakeFirst();
        if (blocker) {
          return {
            blocked: "firing-ahead",
            triggerId: candidate.triggerId,
          };
        }
      }
    }
  }
  // Follow ./lock-order.ts: an ambiguous prior dispatch may requeue a command
  // just as the old Runner commits its terminal event.
  const run = observed.runId
    ? await transaction
        .selectFrom("runs")
        .selectAll()
        .where("id", "=", observed.runId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow()
    : undefined;
  if (run?.finishIntent) return null;
  if (
    observed.type === "run.steer" &&
    run &&
    (run.status === "queued" || run.status === "starting" || run.status === "waiting")
  ) {
    return null;
  }
  if (
    run?.assignmentId &&
    observed.type !== "run.interrupt" &&
    (await assignmentWasCancelled(transaction, run.assignmentId))
  )
    return null;
  if (observed.type === "request.respond") {
    const payload = requestResponseCommandPayload(observed.payload);
    const reservation = await transaction
      .selectFrom("requests")
      .select("id")
      .where("id", "=", payload.requestId)
      .$if(observed.runId !== null, (builder) =>
        builder.where("originatingRunId", "=", observed.runId!),
      )
      .$if(observed.threadId !== null, (builder) =>
        builder.where("originatingThreadId", "=", observed.threadId!),
      )
      .where("responseCommandId", "=", observed.id)
      .where("status", "=", "pending")
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!reservation) {
      await transaction
        .updateTable("commands")
        .set({
          lastError: jsonValue({
            message: "The Request response reservation is no longer valid",
          }),
          status: "failed",
          updatedAt: new Date(),
        })
        .where("id", "=", observed.id)
        .where("status", "=", "pending")
        .execute();
      return null;
    }
  }
  if (runnerControlCommandTypes.includes(observed.type as RunnerControlCommandType)) {
    const predecessor = await transaction
      .selectFrom("commands as predecessor")
      .innerJoin("commands as candidate", (join) => join.on("candidate.id", "=", observed.id))
      .select("predecessor.id")
      .whereRef("predecessor.threadId", "=", "candidate.threadId")
      .where("predecessor.id", "!=", observed.id)
      .where("predecessor.type", "in", runnerControlCommandTypes)
      .where((expression) =>
        expression.and([
          expression.or([
            expression("predecessor.type", "!=", "run.steer"),
            sqlPayloadFlag("predecessor", "batchedInExecute", false),
          ]),
          expression.or([
            expression("predecessor.type", "!=", "run.restart"),
            sqlPayloadFlag("predecessor", "deferred", false),
          ]),
        ]),
      )
      .$if(observed.type === "run.interrupt" && observed.runId !== null, (query) =>
        query.where((expression) =>
          expression.or([
            expression("predecessor.type", "!=", "run.steer"),
            expression("predecessor.runId", "is distinct from", observed.runId),
          ]),
        ),
      )
      .$if(
        (observed.type === "request.respond" || observed.type === "node.stop") &&
          observed.runId !== null,
        (query) =>
          query.where((expression) =>
            expression.or([
              expression("predecessor.type", "!=", "run.steer"),
              expression("predecessor.status", "!=", "pending"),
              expression("predecessor.runId", "is distinct from", observed.runId),
            ]),
          ),
      )
      .where((expression) =>
        expression.or([
          // Fence any already-dispatched control regardless of creation order so
          // bypassing a pending steer never allows two simultaneous in-flight controls.
          expression("predecessor.status", "=", "dispatched"),
          expression.and([
            expression("predecessor.status", "=", "pending"),
            sql<boolean>`(predecessor.created_at, predecessor.id) < (candidate.created_at, candidate.id)`,
          ]),
        ]),
      )
      .executeTakeFirst();
    if (predecessor) return null;
  }
  let workIsAvailable = true;
  let observedWorkAuthoritySource: Readonly<Record<string, unknown>> | undefined;
  let restart: RunAttemptRow | undefined;
  if (observed.type === "run.execute") {
    if (!run || !observed.threadId || run.threadId !== observed.threadId) {
      throw new OpensteerError({
        code: "conflict",
        message: "The Run cannot enter starting from its current state",
      });
    }
    // Another dispatcher may have won this pending Command after we observed
    // it. Claim is a competing lease operation, so that race is an ordinary
    // miss rather than a malformed state.
    if (run.status !== "queued") return null;
    const work = await transaction
      .selectFrom("threadWorkInputs")
      .select(["messageId", "authoritySource"])
      .where("messageId", "=", run.seedInputId)
      .where((expression) =>
        expression.or([
          expression("state", "=", "pending"),
          expression.and([expression("state", "=", "claimed"), expression("runId", "=", run.id)]),
        ]),
      )
      .executeTakeFirst();
    observedWorkAuthoritySource = work?.authoritySource;
    // A cancelled seed still has a reserved Run and command to settle. Refusing
    // the claim here would leave both pending forever after authority revocation.
    // A restart's attempt starts with the messages steered into it; its seed
    // was delivered to the attempt it replaces.
    restart = await pendingReplacementAttempt(transaction, run.id);
    workIsAvailable = work !== undefined || restart !== undefined;
    const predecessor = await transaction
      .selectFrom("runs")
      .select("id")
      .where("threadId", "=", observed.threadId)
      .where("runOrdinal", "<", run.runOrdinal)
      .where("status", "in", nonTerminalRunStatuses)
      .executeTakeFirst();
    if (predecessor) return null;
  }
  let lockedExecuteThread: ThreadRow | undefined;
  let executeThreadAdmitted = false;
  if (observed.type === "run.execute") {
    if (!run) throw new Error("Claim Run lock was not established");
    const locked = await transaction
      .selectFrom("threads")
      .selectAll("threads")
      .select(
        executionEnvironmentAdmitted(sql.ref("threads.environmentId"), observed.requestedBy).as(
          "executionAdmitted",
        ),
      )
      .where("threads.id", "=", run.threadId)
      .forNoKeyUpdate("threads")
      .executeTakeFirstOrThrow();
    if (locked.inputQueuePaused) return null;
    const { executionAdmitted, ...threadRow } = locked;
    lockedExecuteThread = threadRow;
    executeThreadAdmitted = executionAdmitted === true;
  }
  let terminalFailure = triggerAuthorityLost
    ? "Automation execution authority is no longer active."
    : observed.type === "run.execute"
      ? !observed.threadId || !observed.environmentId || !executeThreadAdmitted
        ? "Execution authority for this Thread is no longer available."
        : undefined
      : observed.type === "trigger.execute" &&
          (!observed.threadId ||
            !observed.environmentId ||
            !(await threadExecutionIsAvailableToUser(
              transaction,
              observed.threadId,
              observed.requestedBy,
            )))
        ? "Execution authority for this Thread is no longer available."
        : undefined;
  let terminalFailureInput: "seed-input" | undefined;
  if (lineage && run && !terminalFailure) {
    let originConnectionId: string | null;
    if (lockedExecuteThread) {
      originConnectionId = lockedExecuteThread.originConnectionId;
    } else {
      await lockThreadRow(transaction, run.threadId);
      const thread = await transaction
        .selectFrom("threads")
        .select("originConnectionId")
        .where("id", "=", run.threadId)
        .executeTakeFirstOrThrow();
      originConnectionId = thread.originConnectionId;
    }
    let waiting = false;
    let chatEnded = false;
    // Its standing, with whether it still holds the computer the Run works on, in one statement:
    // a Run or a steer of its lineage on a computer it no longer holds ends here.
    const connection = await liveAgentConnection(transaction, observed.requestedBy, lineage, {
      acting: false,
      computer: { environmentId: run.environmentId },
    }).catch((error: unknown) => {
      if (error instanceof OpensteerError && error.code === "not_found") return null;
      if (error instanceof OpensteerError && error.code === "forbidden") {
        waiting = connectionIsWaiting(error);
        chatEnded = error.message === chatEndedMessage;
        return null;
      }
      throw error;
    });
    // A chat paused after this command was listed: its Run, or a message steered into one, is
    // held, pending, with its message kept, and is listed again when the chat is back. Only an
    // end is terminal. The one read that found it not live said which.
    if (
      !connection &&
      (observed.type === "run.execute" || observed.type === "run.steer") &&
      waiting
    )
      return null;
    if (
      !connection ||
      !agentGrantAllowsTasks(connection.grant) ||
      !sendEligible(connection, originConnectionId) ||
      ((observed.type === "run.steer" || run.admittedGrantRevision !== null) &&
        !meetsConnectionFloor(connection, run.admittedGrantRevision, run.admittedAccessMode))
    ) {
      terminalFailure = chatEnded
        ? chatEndedMessage
        : "The connected agent's access ended before this work could be delivered.";
      if (observed.type === "run.execute") terminalFailureInput = "seed-input";
    }
  }
  // A Run whose message's sender may no longer speak (the person linked "me" to another
  // identity) ends at its claim, as a queued message is cancelled at its turn: its message is
  // cancelled with it, and the chat hears nothing (run-finalization reads this failure).
  if (lineage && run && observed.type === "run.execute" && !terminalFailure && workIsAvailable) {
    const seed = await transaction
      .selectFrom("threadInputs")
      .select(["authoritySource", "connectionId", "requestedBy", "state"])
      .where("messageId", "=", run.seedInputId)
      .executeTakeFirst();
    if (seed && seed.state === "pending" && !(await chatSenderMaySpeak(transaction, seed))) {
      terminalFailure = senderUnlinkedFailure;
      terminalFailureInput = "seed-input";
    }
  }
  if (observed.type === "run.execute" && !terminalFailure && !workIsAvailable) {
    terminalFailure = "The queued work item is no longer available.";
    terminalFailureInput = "seed-input";
  }
  if (observed.type === "run.steer" && run) {
    const steer = await transaction
      .selectFrom("threadInputs")
      .select(["messageId", "runId", "state"])
      .where("steerCommandId", "=", observed.id)
      .executeTakeFirst();
    await lockThreadRow(transaction, run.threadId);
    const currentThread = await transaction
      .selectFrom("threads")
      .select(["inputQueuePaused", "status"])
      .where("id", "=", run.threadId)
      .executeTakeFirstOrThrow();
    if (
      !steer ||
      steer.state !== "claimed" ||
      steer.runId !== run.id ||
      run.status !== "running" ||
      run.threadId !== observed.threadId ||
      run.environmentId !== observed.environmentId ||
      currentThread.inputQueuePaused ||
      currentThread.status === "archived" ||
      !(await runHasActiveGrant(transaction, run.id)) ||
      !(await threadExecutionIsAvailableToUser(transaction, run.threadId, observed.requestedBy))
    ) {
      terminalFailure =
        "The Run can no longer accept this message under its original execution authority.";
    }
  }
  if (run && observed.type === "run.execute") {
    await lockRunProjectionRows(transaction, {
      everySession: true,
      runIds: [run.id],
      threadIds: [run.threadId],
    });
    const needsTaskQuestionCheck =
      !observedWorkAuthoritySource ||
      (observedWorkAuthoritySource.kind === "platform" &&
        observedWorkAuthoritySource.cause === taskQuestionCause);
    if (
      !terminalFailure &&
      needsTaskQuestionCheck &&
      !(await taskQuestionNoticeIsPending(transaction, run.seedInputId))
    ) {
      terminalFailure = "The task question was already answered or withdrawn.";
      terminalFailureInput = "seed-input";
    }
  }
  let claim = transaction
    .updateTable("commands")
    .set((expressions) => ({
      attempts: expressions("attempts", "+", 1),
      dispatcherId,
      status: "dispatched" as const,
      updatedAt: new Date(),
    }))
    .where("id", "=", observed.id)
    .where("status", "=", "pending");
  claim = observed.runId
    ? claim.where("runId", "=", observed.runId)
    : claim.where("runId", "is", null);
  const command = await claim.returningAll().executeTakeFirst();
  if (!command) return null;

  // Control commands target an already active Run and must not rewrite its
  // state. Only dispatching the original turn transitions queued -> starting.
  if (command.type === "run.execute" && !terminalFailure) {
    if (!run || run.status !== "queued") {
      throw new Error("Claimed Run state changed");
    }
    if (!restart)
      await claimRunInputBatch(transaction, run.id, {
        run,
        ...(lockedExecuteThread ? { thread: lockedExecuteThread } : {}),
        deferThreadProject: true,
      });
    else if (restart.reason !== "recovery" && command.attempts === 1)
      await claimConversationBatch(
        transaction,
        run.id,
        await restartBatchCapacity(transaction, run.id),
        {
          run,
          ...(lockedExecuteThread ? { thread: lockedExecuteThread } : {}),
        },
      );
    const started = await transaction
      .updateTable("runs")
      .set({
        status: "starting",
      })
      .where("id", "=", run.id)
      .where("status", "=", "queued")
      .executeTakeFirst();
    if (started.numUpdatedRows !== 1n) {
      throw new OpensteerError({
        code: "conflict",
        message: "The Run could not enter starting atomically",
      });
    }
    await commitPersonalMutation(transaction, (tx, mutation) =>
      recordExecutionRunChange(tx, mutation, {
        runId: run.id,
        threadId: run.threadId,
        transition: "status",
      }),
    );
    await projectThreadState(transaction, run.threadId, command.updatedAt);
    if (run.assignmentId) await assignmentActivityEventsForRun(transaction, run.id);
  }
  return {
    command,

    ...(terminalFailure
      ? {
          terminalFailure,
        }
      : {}),
    ...(terminalFailureInput
      ? {
          terminalFailureInput,
        }
      : {}),
  };
}
const runnerControlCommandTypes = [
  "node.stop",
  "request.respond",
  "run.interrupt",
  "run.restart",
  "run.steer",
] as const;
type RunnerControlCommandType = (typeof runnerControlCommandTypes)[number];
interface SucceededCommand {
  readonly revokedGrants: readonly RevokedRunGrant[];
}
async function settleClaimedCommand(
  transaction: Transaction<DatabaseSchema>,
  commandId: CommandRow["id"],
  from: "dispatched" | "unknown",
  status: "succeeded" | "failed",
  now: Date,
  failure?: object,
) {
  const settled = await transaction
    .updateTable("commands")
    .set({
      lastError: failure ? jsonValue(storableJson(failure)) : null,
      status,
      updatedAt: now,
    })
    .where("id", "=", commandId)
    .where("status", "=", from)
    .returning(["type", "threadId"])
    .executeTakeFirst();
  if (from === "dispatched" && settled?.type === "run.interrupt" && settled.threadId)
    markOwnWorkChanged(transaction, settled.threadId);
  return settled;
}

async function succeedCommandInTransaction(
  transaction: Transaction<DatabaseSchema>,
  commandId: CommandRow["id"],
): Promise<SucceededCommand> {
  const none: SucceededCommand = {
    revokedGrants: [],
  };
  const observed = await transaction
    .selectFrom("commands")
    .leftJoin("threads", "threads.id", "commands.threadId")
    .select([
      "commands.payload",
      "commands.runId",
      "commands.type",
      "threads.environmentId",
      "threads.id as threadId",
    ])
    .where("commands.id", "=", commandId)
    .executeTakeFirst();
  if (!observed) return none;
  if (observed.runId) {
    const run = await transaction
      .selectFrom("runs")
      .select("id")
      .where("id", "=", observed.runId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!run) return none;
  }
  if (observed.threadId) await lockThreadRow(transaction, observed.threadId);
  const responsePayload =
    observed.type === "request.respond" ? requestResponseCommandPayload(observed.payload) : null;
  // An accepted answer can be what lets the Run work again, so its projection
  // and the person's waiting messages are fenced before the Request.
  if (responsePayload && observed.runId && observed.threadId)
    await lockRunProjectionRows(transaction, {
      runIds: [observed.runId],
      commandIds: [commandId],
      threadIds: [observed.threadId],
    });
  const pending =
    responsePayload && observed.runId
      ? await transaction
          .selectFrom("requests")
          .selectAll()
          .where("id", "=", responsePayload.requestId)
          .where("originatingRunId", "=", observed.runId)
          .where("responseCommandId", "=", commandId)
          .where("status", "=", "pending")
          .forNoKeyUpdate()
          .executeTakeFirst()
      : null;
  if (responsePayload && (!pending || pending.revision !== responsePayload.expectedRevision))
    return none;
  const command = await transaction
    .selectFrom("commands")
    .select(["id", "status", "type"])
    .where("id", "=", commandId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!command || (command.status !== "dispatched" && command.status !== "unknown")) return none;
  const now = new Date();
  await settleClaimedCommand(transaction, commandId, command.status, "succeeded", now);
  if (responsePayload && pending && observed.runId && observed.threadId && observed.environmentId) {
    const request = requestFromRow(pending);
    const resolved = await transaction
      .updateTable("requests")
      .set({
        resolvedAt: now,
        resolvedBy:
          responsePayload.settlementProvenance && "kind" in responsePayload.settlementProvenance
            ? null
            : responsePayload.requestedBy,
        settlementProvenance: responsePayload.settlementProvenance
          ? jsonValue(responsePayload.settlementProvenance)
          : null,
        response: jsonValue(responsePayload.response),
        responseCommandId: null,
        status: requestStatusFromValidatedResponse(request, responsePayload.response),
      })
      .where("id", "=", responsePayload.requestId)
      .where("originatingRunId", "=", observed.runId)
      .where("responseCommandId", "=", commandId)
      .where("status", "=", "pending")
      .returningAll()
      .executeTakeFirst();
    if (!resolved) return none;
    if (!responsePayload.settlementProvenance || !("kind" in responsePayload.settlementProvenance))
      await recordPersonWaited(transaction, observed.runId);
    await refreshRequestState(transaction, resolved.id);
    // The engine has its last answer: the Run is working again, which is
    // also when the person's messages written meanwhile can reach it.
    const stillAsking = await transaction
      .selectFrom("requests")
      .select("id")
      .where("originatingRunId", "=", observed.runId)
      .where("mode", "=", "live")
      .where("status", "=", "pending")
      .executeTakeFirst();
    let revokedGrants: readonly RevokedRunGrant[] = [];
    if (!stillAsking) {
      const resumed = await transaction
        .updateTable("runs")
        .set({
          status: "running",
        })
        .where("id", "=", observed.runId)
        .where("status", "=", "waiting")
        .executeTakeFirst();
      if (resumed.numUpdatedRows === 1n) {
        // The resumed state is projected before a hand-off can restart the attempt:
        // thread state ranks ahead of run attempts, and a restart leaves the Run running.
        await updateExecutionThread(transaction, observed.threadId, now);
        await commitPersonalMutation(transaction, (tx, mutation) =>
          recordExecutionRunChange(tx, mutation, {
            runId: observed.runId!,
            threadId: observed.threadId!,
            transition: "status",
          }),
        );
        const handed = await deliverConversationInputsInTransaction(transaction, observed.runId);
        revokedGrants = handed.revokedGrants;
        await wakeParkedSteersIfAny(transaction, observed.runId);
      }
    }
    await assignmentActivityEventsForRun(transaction, observed.runId);
    return {
      revokedGrants,
    };
  }
  if (
    observed.type !== "run.steer" ||
    !observed.runId ||
    !observed.threadId ||
    !observed.environmentId
  )
    return none;
  const steer = await transaction
    .selectFrom("threadInputs")
    .select("messageId")
    .where("steerCommandId", "=", commandId)
    .where("runId", "=", observed.runId)
    .executeTakeFirst();
  if (!steer) return none;
  const inputRow = await transaction
    .updateTable("threadInputs")
    .set({
      deliveredAt: now,
      state: "delivered",
      updatedAt: now,
    })
    .where("messageId", "=", steer.messageId)
    .where("state", "in", ["claimed", "unknown"])
    .returningAll()
    .executeTakeFirst();
  if (!inputRow) return none;
  await publishExecutionInput(transaction, inputRow);
  return none;
}

function requestResponseDispatchConflict(): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: "The Request response reservation was cancelled before dispatch",
  });
}
export function assertRequestResponse(
  request: Request,
  response: RequestResponse,
  allowSecrets: boolean,
): void {
  if (request.status !== "pending") {
    throw new OpensteerError({
      code: "conflict",
      message: "Request is already resolved",
    });
  }
  if (request.presentation.kind !== response.kind) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Response kind does not match the pending Request",
    });
  }
  if (response.kind === "choice") {
    if (
      request.presentation.kind !== "choice" ||
      !request.presentation.options.some((option) => option.id === response.optionId)
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Unknown Request option",
      });
    }
    return;
  }
  if (response.kind === "external") return;
  if (request.presentation.kind !== "form") {
    throw new OpensteerError({
      code: "bad_request",
      message: "Request does not accept a form",
    });
  }
  if (!allowSecrets && request.presentation.fields.some((field) => field.secret)) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Secret answers require the live response channel",
    });
  }
  const problem = requestFormAnswersProblem(
    request.presentation.fields,
    response.answers,
    response.attachments,
  );
  if (problem !== null) throw new OpensteerError({ code: "bad_request", message: problem });
}
function redactSecretRequestAnswers(request: Request, response: RequestResponse): RequestResponse {
  if (request.presentation.kind !== "form" || response.kind !== "form") return response;
  const secretFieldIds = new Set(
    request.presentation.fields.filter((field) => field.secret).map((field) => field.id),
  );
  if (secretFieldIds.size === 0) return response;
  return {
    answers: Object.fromEntries(
      Object.entries(response.answers).map(([fieldId, answers]) => [
        fieldId,
        secretFieldIds.has(fieldId) ? [] : answers,
      ]),
    ),
    kind: "form",
  };
}

/**
 * Runner ACKs only retain the redacted form response. Admission already validated the
 * original plaintext response before sealing it, so terminalization must not require
 * redacted secret answers to be present again.
 */
function requestStatusFromValidatedResponse(
  request: Request,
  response: RequestResponse,
): "fulfilled" | "declined" {
  if (response.kind !== "choice" || request.presentation.kind !== "choice") return "fulfilled";
  const option = request.presentation.options.find(({ id }) => id === response.optionId)!;
  return requestOptionDeclines(option) ? "declined" : "fulfilled";
}

/**
 * The admission every Thread turn shares: personal ownership and execution authority, taken under the documented
 * declared lock order in ./lock-order.ts.
 */
function canonicalRunnerControlInput(input: RunnerControlInput): Readonly<Record<string, unknown>> {
  switch (input.type) {
    case "request.respond":
      return {
        requestId: input.requestId,
        expectedRevision: PersonalRevisionSchema.parse(input.expectedRevision),
        idempotencyKey: input.idempotencyKey,
        requestedBy: input.requestedBy,
        responseFingerprint: input.sealedResponse.requestFingerprint,
        ...(input.agentResponder
          ? {
              agentResponder: AgentRequestResponderSchema.parse(input.agentResponder),
            }
          : {}),
        runId: input.runId,
        threadId: input.threadId,
        type: input.type,
      };
    case "run.interrupt":
      return {
        ...(input.stop ? { stop: input.stop } : {}),
        ...(input.keepQueueRunning ? { keepQueueRunning: true } : {}),
        ...(input.expectedBindingGeneration !== undefined
          ? { expectedBindingGeneration: input.expectedBindingGeneration }
          : {}),
        idempotencyKey: input.idempotencyKey,
        requestedBy: input.requestedBy,
        runId: input.runId,
        threadId: input.threadId,
        type: input.type,
      };
  }
}
function omitRequestResponse(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const {
    response: _response,
    settlementProvenance: _provenance,
    ...safe
  } = payload as Readonly<Record<string, unknown>>;
  return safe;
}
function requestResponseCommandPayload(payload: unknown): {
  readonly requestId: RequestId;
  readonly expectedRevision: string;
  readonly requestedBy: UserId;
  readonly response: RequestResponse;
  readonly settlementProvenance?:
    z.infer<typeof RequestAgentAnswererSchema> | z.infer<typeof RequestSettlementProvenanceSchema>;
} {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new OpensteerError({
      code: "internal",
      message: "Request response command is invalid",
    });
  }
  const value = payload as Readonly<Record<string, unknown>>;
  return {
    ...(value.settlementProvenance
      ? {
          settlementProvenance: RequestAgentAnswererSchema.or(
            RequestSettlementProvenanceSchema,
          ).parse(value.settlementProvenance),
        }
      : {}),
    requestId: RequestIdSchema.parse(value.requestId),
    expectedRevision: PersonalRevisionSchema.parse(value.expectedRevision),
    requestedBy: UserIdSchema.parse(value.requestedBy),
    response: RequestResponseSchema.parse(value.response),
  };
}
function dispatchFailure(publicMessage: string): {
  readonly code: "dispatch_failed";
  readonly message: string;
  readonly retryable: false;
  readonly status: "failed";
} {
  const message = publicMessage.trim().slice(0, 500);
  return {
    code: "dispatch_failed",
    message: message || "The AI engine could not be started.",
    retryable: false,
    status: "failed",
  };
}
export async function enqueueRunnerControl(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: RunnerControlInput,
): Promise<{
  readonly command: CommandRow;

  readonly revokedGrants: readonly RevokedRunGrant[];
  readonly wasDuplicate: boolean;
}> {
  if (input.type === "request.respond") {
    if (input.agentResponder && input.agentResponder.authority.userId !== input.requestedBy)
      throw new OpensteerError({
        code: "forbidden",
        message: "Request is unavailable",
      });
    requireBoundedIdentity(
      input.sealedResponse.requestFingerprint,
      "Request response fingerprint",
      255,
    );
  }
  return commitPersonalMutation(database, (transaction) =>
    enqueueRunnerControlInTransaction(transaction, links, input),
  );
}
export async function enqueueRunnerControlInTransaction(
  transaction: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  input: RunnerControlInput,
) {
  await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
  if (input.type === "run.interrupt")
    await lockThreadCaller(transaction, input.authority, [input.runId]);
  if (input.type === "request.respond" && input.agentResponder)
    await lockThreadCaller(transaction, input.agentResponder.authority, [input.runId]);
  const existing = await findCommandByIdempotency(
    transaction,
    input.requestedBy,
    input.idempotencyKey,
  );
  if (existing) {
    const controlPayload = canonicalRunnerControlInput(input);
    const comparableExistingPayload =
      input.type === "request.respond" ? omitRequestResponse(existing.payload) : existing.payload;
    if (
      existing.type !== input.type ||
      existing.threadId !== input.threadId ||
      !isDeepStrictEqual(comparableExistingPayload, controlPayload)
    ) {
      throw idempotencyConflict(input.idempotencyKey);
    }
    if (input.type === "run.interrupt") {
      await assertThreadCaller(transaction, input.authority, {
        threadId: input.threadId,
      });
    }
    if (input.type === "request.respond" && input.agentResponder)
      await assertAgentRequestTarget(transaction, input.agentResponder.authority, input.threadId);
    return {
      command: existing,

      revokedGrants: [],
      wasDuplicate: true,
    };
  }
  return applyRunnerControl(transaction, links, input);
}

/** The owning message has the receipt. Each answer is private to its newly allocated message id. */
export function declineForMessage(
  transaction: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  input: Extract<RunnerControlInput, { type: "request.respond" }>,
) {
  return applyRunnerControl(transaction, links, input);
}

/** The task Stop transaction holds the caller, Runs, threads and projection rows for the batch. */
export function applyAdmittedTaskStopInterrupt(
  transaction: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  input: Extract<RunnerControlInput, { type: "run.interrupt" }>,
  authoritySource: Readonly<Record<string, unknown>>,
) {
  return applyRunnerControl(transaction, links, input, authoritySource);
}

async function applyRunnerControl(
  transaction: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  input: RunnerControlInput,
  taskStopAuthority?: Readonly<Record<string, unknown>>,
) {
  const controlPayload = canonicalRunnerControlInput(input);
  const thread = await transaction
    .selectFrom("threads")
    .select(["environmentId", "id", "originConnectionId", "purpose", "status"])
    .where("id", "=", input.threadId)
    .executeTakeFirst();
  if (!thread)
    throw new OpensteerError({
      code: "not_found",
      message: "Task not found",
    });
  let targetRunStatus: RunRow["status"] | null = null;
  let targetRunMayHaveBeenSent = false;
  let targetRunBinding: number | null = null;
  {
    const run = await transaction
      .selectFrom("runs")
      .select([
        "bindingGeneration",
        "connectionId",
        "id",
        "requestedBy",
        "status",
        "threadId",
        "finishIntent",
      ])
      .where("id", "=", input.runId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!run || run.threadId !== input.threadId) {
      throw new OpensteerError({
        code: "not_found",
        message: "Run not found for thread",
      });
    }
    if (
      input.type === "run.interrupt" &&
      input.expectedBindingGeneration !== undefined &&
      run.bindingGeneration !== input.expectedBindingGeneration
    )
      throw new OpensteerError({ code: "conflict", message: "The Run execution changed" });
    if (run.finishIntent)
      throw new OpensteerError({
        code: "conflict",
        message: "The Run is finishing",
        retryable: true,
      });
    if (["completed", "failed", "interrupted"].includes(run.status)) {
      throw new OpensteerError({
        code: "conflict",
        message: "Run is already terminal",
      });
    }
    targetRunStatus = run.status;
    targetRunBinding = run.bindingGeneration;
    targetRunMayHaveBeenSent = run.bindingGeneration !== null;
    if (
      input.type === "run.interrupt" &&
      input.expectedBindingGeneration !== undefined &&
      run.status === "starting" &&
      run.connectionId &&
      run.bindingGeneration !== null
    ) {
      const attempt = await attemptForBinding(transaction, run.id, run.bindingGeneration);
      if (
        attempt?.connectionId === run.connectionId &&
        attempt.admittedGrantRevision === null &&
        attempt.firstEventAt === null
      )
        targetRunMayHaveBeenSent = false;
    }
    await requirePersonalOwner(transaction, input.requestedBy);
    if (input.type === "request.respond" && run.status !== "waiting") {
      throw new OpensteerError({
        code: "conflict",
        message: "Run is not awaiting a Request",
      });
    }
    if (input.type === "request.respond" && !(await runHasActiveGrant(transaction, run.id))) {
      throw new OpensteerError({
        code: "conflict",
        message: "This Run was stopped, so it no longer takes answers",
      });
    }
    if (input.type === "request.respond") {
      await assertRequestOriginMayContinue(transaction, run.requestedBy, {
        connectionId: run.connectionId,
        threadOriginConnectionId: thread.originConnectionId,
      });
    }
  }
  if (input.type === "run.interrupt" && !taskStopAuthority)
    await assertThreadCaller(transaction, input.authority, {
      threadId: input.threadId,
    });
  if (input.type === "request.respond" && input.agentResponder)
    await assertAgentRequestTarget(transaction, input.agentResponder.authority, input.threadId);
  // Binding and stamping a connection handoff both require a starting Run under this lock.
  const endsHere =
    input.type === "run.interrupt" &&
    (targetRunStatus === "queued" || (targetRunStatus === "starting" && !targetRunMayHaveBeenSent));
  // Nothing of it ran yet: whoever was to start it finds the Home sealed and puts it back.
  if (endsHere && input.type === "run.interrupt" && input.forMove)
    throw new OpensteerError({ code: "conflict", message: "The Run has not started" });
  if (input.type === "run.interrupt") {
    await lockThreadRow(transaction, thread.id);
    if (thread.purpose === "voice") {
      // Stopping a conversation's reply ends that exchange; the conversation
      // stays open, so the person's next message is answered without a Resume.
      await lockRunProjectionRows(transaction, {
        runIds: [input.runId],
        threadIds: [thread.id],
      });
      await settleStoppedConversationInputs(transaction, input.runId);
    } else if (!input.keepQueueRunning) {
      await pauseThreadQueueForStop(transaction, thread.id, input.requestedBy);
    }
    // Finalizing a Run that ends here settles its Requests and Thread state; one that goes on is
    // told of what it asked first (`recoverLostRunTransaction`).
    if (!endsHere && !input.forMove) {
      // Nothing a stopped Run asked for can be answered any more, nor any command it proposed.
      await cancelPending(transaction, {
        reason: "run-ended",
        resolvedAt: new Date(),
        runId: input.runId,
        cancelHandedOffPlugins: true,
        cancelProposals: input.type === "run.interrupt",
      });
      // With nothing left to answer, the Run is running again until it stops.
      await transaction
        .updateTable("runs")
        .set({ status: "running" })
        .where("id", "=", input.runId)
        .where("status", "=", "waiting")
        .executeTakeFirst();
      await updateExecutionThread(transaction, thread.id, new Date());
    }
  }
  const actorPrincipalId = await principalIdForUser(transaction, input.requestedBy);
  let reservedRequest: {
    readonly requestId: RequestId;
    readonly response: RequestResponse;
  } | null = null;
  if (input.type === "request.respond") {
    const pending = await transaction
      .selectFrom("requests")
      .selectAll()
      .where("id", "=", input.requestId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !pending ||
      pending.status !== "pending" ||
      pending.responseCommandId !== null ||
      pending.mode !== "live" ||
      pending.originatingRunId !== input.runId ||
      pending.originatingThreadId !== input.threadId
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "Response does not match the Run's pending Request",
      });
    }
    assertRequestRevision(pending, input.expectedRevision);
    const request = requestFromRow(pending);
    await requirePersonalOwner(transaction, input.requestedBy);
    if (input.agentResponder)
      assertAgentRequestAnswer(request, input.agentResponder, pending.revision);
    if (
      !input.agentResponder &&
      request.requiredActor === "requester" &&
      request.requestedBy !== input.requestedBy
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Only the member this Request targets may answer it",
      });
    }
    const containsSecrets = hasSecretRequestFields(request);
    assertRequestResponse(request, input.response, containsSecrets);
    reservedRequest = {
      requestId: input.requestId,
      response: redactSecretRequestAnswers(request, input.response),
    };
  }
  const command = await persistRunnerControlCommand(transaction, {
    actorPrincipalId,
    authoritySource: jsonValue(
      taskStopAuthority ??
        (input.type === "run.interrupt" && input.companyStop
          ? { kind: agentsHeldStop, message: input.companyStop }
          : input.type === "run.interrupt" && input.forMove
            ? moveStopAuthority(targetRunBinding)
            : input.type === "run.interrupt" && input.teamCancel
              ? { kind: "team-cancel", ...input.teamCancel }
              : callerAuthoritySource(
                  input.type === "request.respond"
                    ? input.agentResponder?.authority
                    : input.authority,
                  input.requestedBy,
                )),
    ),
    dispatcherId: null,
    environmentId: thread.environmentId,
    id: (input.type === "run.interrupt" ? input.stop?.id : undefined) ?? createId("command"),
    idempotencyKey: input.idempotencyKey,
    lastError: null,
    payload: jsonValue(
      reservedRequest
        ? {
            ...controlPayload,
            response: reservedRequest.response,
            settlementProvenance:
              input.type === "request.respond" && input.agentResponder
                ? {
                    kind: "agent",
                    runId: input.agentResponder.authority.scope.runId,
                    threadId: input.agentResponder.authority.scope.threadId,
                    title: (
                      await transaction
                        .selectFrom("threads")
                        .select("title")
                        .where("id", "=", input.agentResponder.authority.scope.threadId)
                        .executeTakeFirstOrThrow()
                    ).title,
                  }
                : await readRequestSettlementActor(
                    transaction,
                    input.requestedBy,
                    input.type === "request.respond" ? input.settlementSessionId : undefined,
                  ),
          }
        : controlPayload,
    ),
    ...(input.type === "request.respond"
      ? {
          encryptedRequestResponse: input.sealedResponse.envelope,
          requestResponseKeyVersion: input.sealedResponse.keyVersion,
        }
      : {}),
    requestedBy: input.requestedBy,
    runId: input.runId,
    status: endsHere ? "succeeded" : "pending",
    threadId: input.threadId,
    type: input.type,
  });
  if (reservedRequest) {
    const reserved = await transaction
      .updateTable("requests")
      .set({
        responseCommandId: command.id,
      })
      .where("id", "=", reservedRequest.requestId)
      .where("status", "=", "pending")
      .where("responseCommandId", "is", null)
      .executeTakeFirst();
    if (reserved.numUpdatedRows !== 1n) {
      throw new OpensteerError({
        code: "conflict",
        message: "Request response is already in flight",
      });
    }
  }
  if (endsHere) {
    await finalizeRunTransaction(transaction, {
      completedAt: new Date(),
      currentAttemptUnsent: true,
      links,
      source: "host",
      queuedInputCancellation: "activation-input",
      runId: input.runId,
      status: "interrupted",
    });
    return {
      command,
      revokedGrants: [],
      wasDuplicate: false,
    };
  }
  // Stopping ends what the Run may do now, not only once the Runner has
  // wound it down: its tools stop working while the interrupt is delivered.
  const revokedGrants =
    input.type === "run.interrupt"
      ? await revokeRunGrants(transaction, [input.runId], "stopped")
      : [];
  if (reservedRequest)
    await requestSettlementActor(
      transaction,
      input.requestedBy,
      input.type === "request.respond" ? input.settlementSessionId : undefined,
    );
  if (input.type === "request.respond" && input.agentResponder)
    await assertAgentRequestTarget(transaction, input.agentResponder.authority, input.threadId);
  return {
    command,
    revokedGrants,
    wasDuplicate: false,
  };
}
/**
 * What was waiting when the person pressed Stop waits for them. Not in a chat: Stop ends what it is
 * doing, and held, its own wakes would wait unseen until the person wrote again. For the same
 * reason a Stop sent from a linked chat holds a task only if a message waits: also one on its way
 * into the stopped Run, which comes back when that ends.
 */
export async function pauseThreadQueueForStop(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  requestedBy: UserId,
  fromLinkedChat = false,
) {
  const holds = fromLinkedChat
    ? sql`input_queue_paused or not chat and exists (select 1 from thread_inputs waiting
        where waiting.thread_id = threads.id and waiting.policy <> 'report'
          and waiting.state in ('pending', 'claimed')
          and not exists (select 1 from runs where runs.seed_input_id = waiting.message_id
            and runs.status in (${sql.join([...nonTerminalRunStatuses])})))`
    : sql`input_queue_paused or not chat`;
  await transaction
    .updateTable("threads")
    .set({
      inputQueuePaused: sql<boolean>`${holds}`,
      // A hold the Home put there, such as after a usage limit, becomes the Stop's.
      inputQueuePausedBy: sql<UserId | null>`case when ${holds}
        then coalesce(input_queue_paused_by, ${requestedBy}) end`,
      // Stop is the later word than any schedule to go on when a limit resets, whoever made it.
      limitRecovery: sql<null>`case when limit_recovery->>'autoResume' = 'true' then null
        else limit_recovery end`,
      updatedAt: new Date(),
    })
    .where("id", "=", threadId)
    .execute();
  await commitPersonalMutation(transaction, async (tx, mutation) => {
    await tx
      .updateTable("threads")
      .set({ inputQueueRevision: mutation.sequence, revision: mutation.sequence })
      .where("id", "=", threadId)
      .execute();
  });
  await publishThreadQueues(transaction, threadId);
}

export async function claimNextCommand(
  database: Kysely<DatabaseSchema>,
  environmentId: EnvironmentId,
  dispatcherId: string,
): Promise<ClaimedCommand | null> {
  return commitPersonalMutation(database, async (transaction) => {
    const candidate = await transaction
      .selectFrom("commands")
      .leftJoin("threads", "threads.id", "commands.threadId")
      .leftJoin("runs", "runs.id", "commands.runId")
      .select([
        "runs.connectionId",
        "commands.environmentId as environmentId",
        "commands.id as id",
        "commands.payload as payload",
        "commands.requestedBy as requestedBy",
        "commands.runId as runId",
        "commands.threadId as threadId",
        "commands.type as type",
      ])
      .where("commands.environmentId", "=", environmentId)
      .where("commands.status", "=", "pending")
      .where(sqlDispatchableRunSteer("commands"))
      .where(sqlDispatchableRunRestart("commands"))
      .where((expression) => expression.not(connectionWorkHeld(transaction)))
      .where((expression) =>
        expression.or([
          expression("commands.type", "not in", homeHeldCommandTypes),
          expression.not(homeWorkHeld()),
        ]),
      )
      .where((expression) =>
        expression.or([
          expression("commands.type", "!=", "run.execute"),
          expression.and([
            expression("threads.inputQueuePaused", "=", false),
            // A Run on a computer whose Agents switch is off stays queued there.
            sql<boolean>`not ${environmentAgentsOff(sql.ref("commands.environmentId"))}`,
          ]),
        ]),
      )
      .where(sql<boolean>`not ${workFollowsMainComputer()}`)
      // An automation's program on a computer whose Agents switch is off is held there too,
      // queued, not failed, until the person turns it on again.
      .where((expression) =>
        expression.or([
          expression("commands.type", "!=", "trigger.execute"),
          sql<boolean>`not ${environmentAgentsOff(sql.ref("commands.environmentId"))}`,
        ]),
      )
      .where((expression) =>
        expression.or([
          expression("commands.type", "!=", "run.execute"),
          expression.not(
            expression.exists(
              expression
                .selectFrom("runs as predecessor")
                .innerJoin("runs as candidate", "candidate.threadId", "predecessor.threadId")
                .select("predecessor.id")
                .whereRef("candidate.id", "=", "commands.runId")
                .whereRef("predecessor.runOrdinal", "<", "candidate.runOrdinal")
                .where("predecessor.status", "in", nonTerminalRunStatuses),
            ),
          ),
        ]),
      )
      .orderBy("commands.createdAt", "asc")
      .executeTakeFirst();
    if (!candidate) return null;
    const result = await claimObservedCommand(transaction, candidate, dispatcherId);
    return result && !result.blocked ? result : null;
  });
}

/**
 * The dispatched command is the durable intent. Authorize its handoff under
 * the commit fence, then let the Runner wait on its own transport.
 */
export type RequestResponseSendFence = (
  enqueue: (binding: {
    runId: RunId;
    threadId: ThreadId;
    environmentId: EnvironmentId;
    bindingGeneration: number;
  }) => void,
) => Promise<void>;

export async function dispatchRequestResponse(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
  send: (
    beforeAck: () => Promise<void>,
    fenceSend: RequestResponseSendFence,
    bindingGeneration: number,
  ) => Promise<void>,
): Promise<SucceededCommand> {
  const lockIntent = async (transaction: Transaction<DatabaseSchema>, receipt: boolean) => {
    const observed = await transaction
      .selectFrom("commands")
      .innerJoin("requests", "requests.responseCommandId", "commands.id")
      .innerJoin("runs", "runs.id", "commands.runId")
      .select([
        "runs.connectionId",
        "commands.requestedBy as respondingUserId",
        "commands.payload as responsePayload",
        "commands.runId",
        "commands.threadId",
        "requests.id as requestId",
        "requests.originatingRunId",
        "requests.originatingThreadId",
      ])
      .where("commands.id", "=", commandId)
      .where("commands.type", "=", "request.respond")
      .executeTakeFirst();
    if (
      !observed ||
      !observed.runId ||
      !observed.threadId ||
      observed.runId !== observed.originatingRunId ||
      observed.threadId !== observed.originatingThreadId
    ) {
      throw requestResponseDispatchConflict();
    }
    const payload = observed.responsePayload as Readonly<Record<string, unknown>>;
    const agentResponder = payload.agentResponder
      ? AgentRequestResponderSchema.parse(payload.agentResponder)
      : undefined;
    if (agentResponder && agentResponder.authority.userId !== observed.respondingUserId)
      throw requestResponseDispatchConflict();
    // A Stop can overtake an accepted answer before transport. Never undo a receipt.
    if (!receipt && observed.connectionId) {
      await lockLineageConnection(transaction, observed.connectionId);
      await assertPersonMayContinue(
        transaction,
        observed.respondingUserId,
        observed.connectionId,
        "activate",
      );
    }
    if (agentResponder)
      await lockThreadCaller(transaction, agentResponder.authority, [observed.runId], true);
    const run = await transaction
      .selectFrom("runs")
      .select(["bindingGeneration", "environmentId", "status", "threadId", "finishIntent"])
      .where("id", "=", observed.runId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !run ||
      run.bindingGeneration === null ||
      run.threadId !== observed.threadId ||
      run.finishIntent !== null ||
      !["starting", "running", "waiting"].includes(run.status) ||
      !(await runHasActiveGrant(transaction, observed.runId))
    ) {
      throw requestResponseDispatchConflict();
    }
    await requirePersonalOwner(transaction, observed.respondingUserId);
    if (agentResponder)
      await assertAgentRequestTarget(transaction, agentResponder.authority, observed.threadId, {
        admitted: true,
      });
    await lockThreadRow(transaction, observed.threadId);
    await lockRunProjectionRows(transaction, {
      runIds: [observed.runId],
      commandIds: [commandId],
      threadIds: [observed.threadId],
    });
    const requestRow = await transaction
      .selectFrom("requests")
      .selectAll()
      .where("id", "=", observed.requestId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const command = await transaction
      .selectFrom("commands")
      .select(["id", "requestedBy", "runId", "status", "threadId", "type"])
      .where("id", "=", commandId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !requestRow ||
      requestRow.mode !== "live" ||
      requestRow.status !== "pending" ||
      requestRow.revision !== payload.expectedRevision ||
      requestRow.responseCommandId !== commandId ||
      requestRow.originatingRunId !== observed.runId ||
      requestRow.originatingThreadId !== observed.threadId ||
      !command ||
      command.type !== "request.respond" ||
      (command.status !== "dispatched" && !(receipt && command.status === "unknown")) ||
      command.runId !== observed.runId ||
      command.threadId !== observed.threadId
    ) {
      throw requestResponseDispatchConflict();
    }
    const request = requestFromRow(requestRow);
    if (agentResponder) assertAgentRequestAnswer(request, agentResponder, requestRow.revision);
    if (
      !agentResponder &&
      request.requiredActor === "requester" &&
      request.requestedBy !== command.requestedBy
    ) {
      throw requestResponseDispatchConflict();
    }
    return {
      runId: observed.runId,
      threadId: observed.threadId,
      environmentId: run.environmentId,
      bindingGeneration: run.bindingGeneration,
    };
  };
  const binding = await commitPersonalMutation(database, async (tx) => {
    const binding = await lockIntent(tx, false);
    await stampDispatchIntent(tx, commandId);
    return binding;
  });
  const checkBinding = async (tx: Transaction<DatabaseSchema>, receipt: boolean) => {
    const current = await lockIntent(tx, receipt);
    if (
      current.runId !== binding.runId ||
      current.threadId !== binding.threadId ||
      current.environmentId !== binding.environmentId ||
      current.bindingGeneration !== binding.bindingGeneration
    ) {
      throw requestResponseDispatchConflict();
    }
  };
  let result: SucceededCommand | undefined;
  try {
    await send(
      async () => {
        result = await commitPersonalMutation(database, async (tx) => {
          await checkBinding(tx, true);
          const succeeded = await succeedCommandInTransaction(tx, commandId);
          const accepted = await tx
            .selectFrom("commands")
            .select("id")
            .where("id", "=", commandId)
            .where("status", "=", "succeeded")
            .executeTakeFirst();
          if (!accepted) throw requestResponseDispatchConflict();
          return succeeded;
        });
      },
      async (enqueue) => {
        // Cancellation and binding changes take this same fence. Keep it only
        // through synchronous transport enqueue, never through the receipt.
        await commitPersonalMutation(
          database,
          async (tx) => {
            await checkBinding(tx, false);
            enqueue(binding);
          },
          undefined,
          "non-retrying",
        );
      },
      binding.bindingGeneration,
    );
  } catch (error) {
    if (!result) throw error;
  }
  if (!result) throw requestResponseDispatchConflict();
  return result;
}

async function stampDispatchIntent(
  transaction: Transaction<DatabaseSchema>,
  commandId: CommandRow["id"],
) {
  await transaction
    .updateTable("commands")
    .set({ updatedAt: new Date() })
    .where("id", "=", commandId)
    .where("status", "=", "dispatched")
    .executeTakeFirstOrThrow();
}

export async function listPendingCommands(
  database: Kysely<DatabaseSchema>,
  limit = 500,
): Promise<readonly PendingCommandRow[]> {
  // The predicates on a chat's state and on an automation tick are most of the listing's text,
  // and PostgreSQL plans that text again on every call, for far longer than it takes to run. Ask
  // first which of them any pending command needs: a kind absent here is excluded below, never
  // listed unchecked, and one committed after this read is listed by the pass its commit wakes.
  const present = await database
    .selectFrom("commands")
    .leftJoin("runs", "runs.id", "commands.runId")
    .select([
      sql<boolean | null>`bool_or(commands.type = 'trigger.execute')`.as("ticks"),
      sql<boolean | null>`bool_or(${connectionRun()})`.as("connectionRuns"),
    ])
    .where("commands.status", "=", "pending")
    .executeTakeFirstOrThrow();
  // No pending command at all.
  if (present.ticks === null) return [];
  const ticks = present.ticks;
  const connectionRuns = present.connectionRuns === true;
  return (
    database
      .selectFrom("commands")
      .leftJoin("threads", "threads.id", "commands.threadId")
      .leftJoin("runs", "runs.id", "commands.runId")
      .selectAll("commands")
      .select(
        sql<
          PendingCommandRow["runHarnessInstanceId"]
        >`case when runs.id is not null then ${runAccount} end`.as("runHarnessInstanceId"),
      )
      .select("runs.personWaited as runPersonWaited")
      // A voice call and a compaction fail at once where a message waits for its account's sign-in.
      // Nobody here can sign in to a company's account: its Run goes on to be told so.
      .select(
        sql<boolean>`(runs.voice_session_id is not null or runs.maintenance is not null${
          companyOf(database).current
            ? sql` or exists (select 1 from harness_instances
                where harness_instances.id = ${runAccount}
                  and harness_instances.provided_by is not null)`
            : sql``
        })`.as("runCannotWait"),
      )
      .where("commands.status", "=", "pending")
      .where("runs.finishIntent", "is", null)
      .where(sqlDispatchableRunSteer("commands"))
      .where(sqlDispatchableRunRestart("commands"))
      .where((expression) =>
        expression.or([
          expression("commands.type", "!=", "run.execute"),
          expression.and([
            expression("threads.inputQueuePaused", "=", false),
            // An unconfirmed stop holds the Run until its computer proves it. A computer that holds a
            // task for an engine no Run waits for has nothing to report once that engine is gone, so
            // a refusal alone (`startHoldReason`) only says why it waits: it is offered again.
            expression("threads.unconfirmedStopRunId", "is", null),
            expression("runs.status", "=", "queued"),
            // A Run on a computer whose Agents switch is off is held there, queued, until the
            // person turns it on again.
            sql<boolean>`not ${environmentAgentsOff(sql.ref("commands.environmentId"))}`,
          ]),
        ]),
      )
      .$if(!ticks, (query) => query.where("commands.type", "!=", "trigger.execute"))
      .$if(ticks, (query) =>
        query
          .where((expression) =>
            expression.or([
              expression("commands.type", "!=", "trigger.execute"),
              expression("threads.unconfirmedStopRunId", "is", null),
              expression.exists(
                expression
                  .selectFrom("triggerOccurrences as ended_occurrence")
                  .innerJoin(
                    "triggers as ended_trigger",
                    "ended_trigger.id",
                    "ended_occurrence.triggerId",
                  )
                  .innerJoin("agentConnections", (join) =>
                    join.on(
                      sql<boolean>`agent_connections.id = coalesce(ended_occurrence.connection_id, ended_trigger.origin_connection_id)`,
                    ),
                  )
                  .select("ended_occurrence.id")
                  .whereRef("ended_occurrence.commandId", "=", "commands.id")
                  .where(connectionEnded()),
              ),
            ]),
          )
          // An automation's program on a computer whose Agents switch is off is held there too,
          // queued, not failed, until the person turns it on again.
          .where((expression) =>
            expression.or([
              expression("commands.type", "!=", "trigger.execute"),
              sql<boolean>`not ${environmentAgentsOff(sql.ref("commands.environmentId"))}`,
            ]),
          ),
      )
      .where((expression) =>
        expression.or([
          expression("commands.type", "!=", "run.execute"),
          expression.not(
            expression.exists(
              expression
                .selectFrom("runs as predecessor")
                .innerJoin("runs as candidate", "candidate.threadId", "predecessor.threadId")
                .select("predecessor.id")
                .whereRef("candidate.id", "=", "commands.runId")
                .whereRef("predecessor.runOrdinal", "<", "candidate.runOrdinal")
                .where("predecessor.status", "in", nonTerminalRunStatuses),
            ),
          ),
        ]),
      )
      .where(sql<boolean>`not ${workFollowsMainComputer()}`)
      // A connection's held work is listed again when it can run.
      .where(
        sql<boolean>`not ${connectionRuns ? connectionRunHeld(database) : sql`(${connectionRun()})`}`,
      )
      .$if(ticks, (query) => query.where(sql<boolean>`not ${triggerWorkHeld(database)}`))
      // Work this Home may not start now (lease, seal, moved) waits until it may; controls go on.
      .where((expression) =>
        expression.or([
          expression("commands.type", "not in", homeHeldCommandTypes),
          expression.not(homeWorkHeld()),
        ]),
      )
      .orderBy(sql`runs.person_waited is true`, "desc")
      .orderBy("commands.createdAt", "asc")
      .limit(Math.min(Math.max(limit, 1), 20_000))
      .execute()
  );
}
/** The commands that start or steer work, which wait while this Home may not start work. */
const homeHeldCommandTypes: readonly CommandRow["type"][] = [
  "run.execute",
  "run.steer",
  "trigger.execute",
];
/**
 * The command starts work of a task that is still to be placed on the new main computer. Reads
 * `commands` and the left-joined `threads`.
 */
function workFollowsMainComputer() {
  return sql<boolean>`(commands.type in ('run.execute', 'trigger.execute')
    and ${taskFollowsMainComputer()})`;
}
/** Held connections dispatch neither turns nor automation firings. */
function connectionWorkHeld(database: Kysely<DatabaseSchema>) {
  return sql<boolean>`(${connectionRunHeld(database)}
    or ${triggerWorkHeld(database)})`;
}
/** A Run in a connection's lineage, or a message steered into one. */
function connectionRun() {
  return sql<boolean>`commands.type in ('run.execute', 'run.steer') and runs.connection_id is not null`;
}
/** The Run side of `connectionWorkHeld`. */
function connectionRunHeld(database: Kysely<DatabaseSchema>) {
  return sql<boolean>`(${connectionRun()}
      and exists (
        select 1 from agent_connections
        where agent_connections.id = runs.connection_id
          and ${connectionWaits(database)}))`;
}
/** A move can pause an automation with a scheduled or webhook firing already
 * queued. A deliberate Run now stays available during an explicit pause.
 * A paused chat holds all its work, and a company every program where its limit does. Check at
 * listing and again at claim. */
function firingHeld(
  database: Kysely<DatabaseSchema>,
  commandId: ReturnType<typeof sql.ref> | CommandRow["id"],
) {
  if (programsHeld(companyOf(database).policy)) return sql<boolean>`true`;
  return sql<boolean>`exists (
        select 1 from trigger_occurrences
        join triggers on triggers.id = trigger_occurrences.trigger_id
        left join agent_connections
          on agent_connections.id = triggers.origin_connection_id
        where trigger_occurrences.command_id = ${commandId}
          and (not (${firingMayRun}) or (${connectionWaits(database)})))`;
}
function triggerWorkHeld(database: Kysely<DatabaseSchema>) {
  return sql<boolean>`(commands.type = 'trigger.execute'
    and ${firingHeld(database, sql.ref("commands.id"))})`;
}
export function claimCommand(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
  dispatcherId: string,
): Promise<ClaimedCommand | null>;
export function claimCommand(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
  dispatcherId: string,
  options: { readonly includeBlocked?: boolean },
): Promise<ClaimedCommand | BlockedCommandClaim | null>;
export async function claimCommand(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
  dispatcherId: string,
  options?: { readonly includeBlocked?: boolean },
): Promise<ClaimedCommand | BlockedCommandClaim | null> {
  return commitPersonalMutation(database, async (transaction) => {
    const observed = await transaction
      .selectFrom("commands")
      .leftJoin("runs", "runs.id", "commands.runId")
      .leftJoin("threads", "threads.id", "commands.threadId")
      .select([
        "commands.environmentId",
        "commands.id",
        "commands.payload",
        "commands.requestedBy",
        "commands.runId",
        "commands.threadId",
        "commands.type",
        "runs.connectionId",
        workFollowsMainComputer().as("followsMainComputer"),
        // The Agents switch of its computer, as it stands at the claim.
        environmentAgentsOff(sql.ref("commands.environmentId")).as("agentsOff"),
      ])
      .where("commands.id", "=", commandId)
      .where("commands.status", "=", "pending")
      .executeTakeFirst();
    if (!observed) return null;
    // This Home may not start work now: the work stays queued, held, not failed. The row is read
    // shared so a seal waits for this claim to commit, and every claim after it sees the seal.
    if (homeHeldCommandTypes.includes(observed.type) && (await homeWorkHeldAtClaim(transaction)))
      return null;
    // Switched off since it was listed: the Run or automation program stays queued there, held,
    // not failed.
    if (
      (observed.type === "run.execute" || observed.type === "trigger.execute") &&
      observed.agentsOff
    )
      return null;
    // Its task is to be placed on the new main computer first, and this command with it.
    if (observed.followsMainComputer) return null;
    const result = await claimObservedCommand(transaction, observed, dispatcherId);
    if (result?.blocked && !options?.includeBlocked) return null;
    return result;
  });
}
export async function loadSteerDispatchInput(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
): Promise<{
  readonly message: Message;
  readonly origin: MessageOrigin | undefined;
  readonly run: Run;
  readonly reauthorize?: () => Promise<void>;
  readonly runId: RunId;
  readonly threadId: ThreadId;
}> {
  const row = await database
    .selectFrom("commands")
    .innerJoin("threadInputs", "threadInputs.steerCommandId", "commands.id")
    .innerJoin("messages", "messages.id", "threadInputs.messageId")
    .innerJoin("runs", "runs.id", "commands.runId")
    .selectAll("runs")
    .select([
      "commands.runId as targetRunId",
      "commands.threadId as targetThreadId",
      "messages.author as messageAuthor",
      "messages.content as messageContent",
      "messages.createdAt as messageCreatedAt",
      "messages.id as messageId",
      "messages.kind as messageKind",
      "messages.origin as messageOrigin",
      "messages.quote as messageQuote",
      "messages.runId as messageRunId",
      "messages.sequence as messageSequence",
      "messages.threadId as messageThreadId",
    ])
    .where("commands.id", "=", commandId)
    .where("commands.type", "=", "run.steer")
    .executeTakeFirst();
  if (!row?.targetRunId || !row.targetThreadId) {
    throw new OpensteerError({
      code: "not_found",
      message: "Steer input not found",
    });
  }
  const message = messageFromRow({
    author: row.messageAuthor,
    content: row.messageContent,
    createdAt: row.messageCreatedAt,
    id: row.messageId,
    kind: row.messageKind,
    quote: row.messageQuote,
    runId: row.messageRunId,
    sequence: row.messageSequence,
    threadId: row.messageThreadId,
  });
  const origin = messageOriginFromRow({ origin: row.messageOrigin });
  return {
    message,
    origin,
    run: runFromRow(row),
    ...(row.connectionId
      ? {
          reauthorize: async () => {
            const current = await database
              .selectFrom("runs")
              .innerJoin("threads", "threads.id", "runs.threadId")
              .select([
                "runs.bindingGeneration",
                "runs.status",
                "runs.admittedGrantRevision",
                "runs.admittedAccessMode",
                "threads.originConnectionId",
              ])
              .where("runs.id", "=", row.id)
              .executeTakeFirst();
            // Still holding the computer the Run works on, in the same standing statement.
            const connection = await liveAgentConnection(
              database,
              row.requestedBy,
              row.connectionId!,
              { acting: false, computer: { environmentId: row.environmentId } },
            ).catch((error: unknown) => {
              if (error instanceof OpensteerError && error.code === "not_found")
                throw new OpensteerError({
                  code: "forbidden",
                  message:
                    "The connected agent's access ended before this work could be delivered.",
                });
              throw error;
            });
            if (
              !current ||
              current.bindingGeneration !== row.bindingGeneration ||
              !["running", "waiting"].includes(current.status) ||
              !agentGrantAllowsTasks(connection.grant) ||
              !sendEligible(connection, current.originConnectionId) ||
              !meetsConnectionFloor(
                connection,
                current.admittedGrantRevision,
                current.admittedAccessMode,
              )
            )
              throw new OpensteerError({
                code: "forbidden",
                message: "The connected agent's access ended before this work could be delivered.",
              });
          },
        }
      : {}),
    runId: row.targetRunId,
    threadId: row.targetThreadId,
  };
}
export async function markCommandFrameSent(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
): Promise<void> {
  await commitPersonalMutation(database, async (transaction) => {
    const now = new Date();
    // Stop and dispatch contend for the same occurrence before either locks
    // its command. The registry treats a refusal here as proven unsent.
    const occurrence = await transaction
      .updateTable("triggerOccurrences")
      .set({ frameSentAt: now, provenNotStartedAt: null, updatedAt: now })
      .where("commandId", "=", commandId)
      .where("status", "=", "running")
      .where(sql<boolean>`not (${firingStopped})`)
      .returning(agentFiringStopped.as("agentStopped"))
      .executeTakeFirst();
    if (occurrence?.agentStopped) throw new ConnectionWaiting();
    if (!occurrence)
      throw new OpensteerError({ code: "conflict", message: "This run is no longer active." });
    const command = await transaction
      .updateTable("commands")
      .set({ frameSentAt: now, updatedAt: now })
      .where("id", "=", commandId)
      .where("status", "=", "dispatched")
      .executeTakeFirst();
    if (command.numUpdatedRows === 0n)
      throw new OpensteerError({ code: "conflict", message: "This run is no longer active." });
  });
}

export async function retryCommand(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  commandId: CommandRow["id"],
  error: unknown,
  options?: {
    readonly provenNotStarted?: boolean | undefined;
    /** What to say to a call, which cannot wait for another try, when the Host itself failed. */
    readonly failure?: string | undefined;
  },
): Promise<void> {
  return commitPersonalMutation(database, async (transaction) => {
    const observed = await transaction
      .selectFrom("commands")
      .select(["frameSentAt", "id", "runId", "type"])
      .where("id", "=", commandId)
      .where("status", "=", "dispatched")
      .executeTakeFirst();
    if (!observed) return;
    if (observed.type === "trigger.execute") {
      const [occurrence] = await transaction
        .selectFrom("triggerOccurrences")
        .select([firingStopped.as("stopped"), "frameSentAt"])
        .where("commandId", "=", commandId)
        .orderBy("id", "asc")
        .forNoKeyUpdate()
        .execute();
      // Sending the frame takes the same occurrence lock first.
      if (
        (observed.frameSentAt !== null || occurrence?.frameSentAt != null) &&
        !options?.provenNotStarted
      )
        throw new OpensteerError({
          code: "conflict",
          message: "Cannot retry an automation firing after its dispatch frame was sent.",
        });
      if (occurrence?.stopped)
        return cancelStoppedDispatch(transaction, commandId, options?.provenNotStarted);
    }
    const run = observed.runId
      ? await transaction
          .selectFrom("runs")
          .select(["environmentId", "id", "status", "threadId", "voiceSessionId"])
          .where("id", "=", observed.runId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow()
      : undefined;
    if (observed.type === "run.execute") {
      if (!run || run.status !== "starting") {
        throw new OpensteerError({
          code: "conflict",
          message: "The Run cannot return to queued from its current state",
        });
      }
      if (run.voiceSessionId)
        return finalizeRunTransaction(transaction, {
          runId: run.id,
          completedAt: new Date(),
          ...(options?.provenNotStarted ? { currentAttemptUnsent: true } : {}),
          links,
          source: "host",
          ...(options?.failure
            ? { failure: dispatchFailure(options.failure), status: "failed" as const }
            : { status: "interrupted" as const }),
          queuedInputCancellation: "seed-input",
        });
      await lockThreadRow(transaction, run.threadId);
      await lockRunProjectionRows(transaction, {
        runIds: [run.id],
        threadIds: [run.threadId],
      });
      // A stop is final: the Run ends rather than going back to its queue.
      if (await runWasStopped(transaction, run.id)) {
        return endStoppedUnconfirmedRun(transaction, {
          links,
          runId: run.id,
        });
      }
    }
    let retry = transaction
      .updateTable("commands")
      .set({
        dispatcherId: null,
        frameSentAt: null,
        lastError: safeError(error),
        status: "pending",
        updatedAt: new Date(),
      })
      .where("id", "=", commandId)
      .where("status", "=", "dispatched")
      .returning(["runId", "type"]);
    retry = observed.runId
      ? retry.where("runId", "=", observed.runId)
      : retry.where("runId", "is", null);
    const command = await retry.executeTakeFirst();
    if (command?.type === "run.execute") {
      if (!run) throw new Error("Retry Run lock was not established");
      const causeReason =
        typeof error === "object" &&
        error !== null &&
        "cause" in error &&
        typeof error.cause === "object" &&
        error.cause !== null &&
        "reason" in error.cause &&
        typeof error.cause.reason === "string"
          ? error.cause.reason
          : error instanceof OpensteerError
            ? error.reason
            : undefined;
      return returnRunToQueue(transaction, {
        run,
        startHoldReason:
          causeReason === "previous-stop-unconfirmed" ? "previous-stop-unconfirmed" : null,
      });
    } else if (command?.type === "trigger.execute") {
      await sql`
        insert into trigger_occurrence_attempts (
          occurrence_id, execution_generation, connection_id, runner_id, runner_boot_id,
          admitted_grant_revision, admitted_access_mode, terminal_evidence_at, contact_lost_at
        )
        select id, execution_generation, connection_id, runner_id, runner_boot_id,
          admitted_grant_revision, admitted_access_mode, terminal_evidence_at, contact_lost_at
        from trigger_occurrences
        where command_id = ${commandId} and status = 'running'
          and connection_id is not null and runner_id is not null and runner_boot_id is not null
          and (terminal_evidence_at is null or contact_lost_at is not null)
      `.execute(transaction);
      const now = new Date();
      await transaction
        .updateTable("triggerOccurrences")
        .set({
          admittedGrantRevision: null,
          admittedAccessMode: null,
          error: null,
          terminalEvidenceAt: null,
          contactLostAt: null,
          ...(options?.provenNotStarted ? { frameSentAt: null, provenNotStartedAt: now } : {}),
          runnerBootId: null,
          runnerId: null,
          startedAt: null,
          status: "pending",
          updatedAt: now,
        })
        .where("commandId", "=", commandId)
        .where("status", "=", "running")
        .execute();
    }
    return;
  });
}
export async function failCommand(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  commandId: CommandRow["id"],
  publicMessage: string,
  queuedInputCancellation:
    "activation-input" | "authority-cohort" | "seed-input" = "activation-input",
  failureCode: "dispatch_failed" | "runner_restarted" = "dispatch_failed",
  options?: { readonly provenNotStarted?: boolean | undefined },
): Promise<void> {
  const observed = await database
    .selectFrom("commands")
    .select(["runId", "type"])
    .where("id", "=", commandId)
    .executeTakeFirst();
  if (!observed) return;
  if (observed.type === "node.stop") {
    await failNodeStop(database, commandId, publicMessage);
    return;
  }
  if (observed.type === "run.steer") return refuseSteer(database, commandId, publicMessage);
  const failure = {
    ...dispatchFailure(publicMessage),
    code: failureCode,
  };
  if (observed.type !== "run.execute" || !observed.runId) {
    await commitPersonalMutation(database, async (transaction) => {
      if (observed.type === "trigger.execute") {
        await transaction
          .selectFrom("triggerOccurrences")
          .select("id")
          .where("commandId", "=", commandId)
          .orderBy("id", "asc")
          .forNoKeyUpdate()
          .execute();
      }
      const now = new Date();
      const failed = await settleClaimedCommand(
        transaction,
        commandId,
        "dispatched",
        "failed",
        now,
        failure,
      );
      if (failed?.type === "request.respond") {
        await transaction
          .updateTable("requests")
          .set({
            responseCommandId: null,
          })
          .where("responseCommandId", "=", commandId)
          .where("status", "=", "pending")
          .execute();
      }
      if (observed.type === "trigger.execute") {
        await transaction
          .updateTable("triggerOccurrences")
          .set({
            completedAt: now,
            error: jsonValue(failure),
            ...(options?.provenNotStarted ? { frameSentAt: null, provenNotStartedAt: now } : {}),
            status: "failed",
            updatedAt: now,
          })
          .where("commandId", "=", commandId)
          .where("status", "in", ["pending", "running"])
          .execute();
        await wakeExecutionCommands(transaction);
      }
    });
    return;
  }
  await commitPersonalMutation(database, (transaction) =>
    finalizeRunTransaction(transaction, {
      completedAt: new Date(),
      ...(options?.provenNotStarted ? { currentAttemptUnsent: true } : {}),
      expectedCommandId: commandId,
      mayStillRun: failureCode === "runner_restarted",
      failure,
      links,
      source: "host",
      queuedInputCancellation,
      runId: observed.runId!,
      status: "failed",
    }),
  );
  await drainRunFinish(database, links, observed.runId!);
}
export async function refuseSteer(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
  reason: string,
  reasonCode?: string,
  pendingOnly = false,
): Promise<void> {
  return commitPersonalMutation(database, (transaction) =>
    settleSteer(transaction, commandId, "failed", reason, reasonCode, pendingOnly),
  );
}
export async function markSteerUnknown(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
  reason: string,
): Promise<void> {
  return commitPersonalMutation(database, (transaction) =>
    settleSteer(transaction, commandId, "unknown", reason),
  );
}
export async function succeedCommand(
  database: Kysely<DatabaseSchema>,
  commandId: CommandRow["id"],
): Promise<SucceededCommand> {
  return commitPersonalMutation(database, (transaction) =>
    succeedCommandInTransaction(transaction, commandId),
  );
}

/** Caller owns the Run and projection fences; dispatch happens after commit. */
export async function persistRunnerControlCommand(
  transaction: Transaction<DatabaseSchema>,
  values: InsertObject<DatabaseSchema, "commands">,
): Promise<CommandRow> {
  const command = await transaction
    .insertInto("commands")
    .values(values)
    .returningAll()
    .executeTakeFirstOrThrow();
  if (command.status === "pending") {
    if (command.type === "run.interrupt" && command.threadId)
      markOwnWorkChanged(transaction, command.threadId);
    await wakeExecutionCommands(transaction);
  }
  return command;
}
