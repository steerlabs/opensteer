import { stopBackgroundWorkInTransaction } from "./background-work-store.js";
import { immediateRepeatsSpent, scheduleDelegatedRecovery } from "./usage-limit-recovery-store.js";
import { deleteTerminalRunReceipts } from "./personal-runner-receipts.js";
import { lockRunProjectionRows } from "./run-projection-locks.js";
import { refreshRequestState } from "./request-persistence.js";
import { ChannelConversationIdSchema } from "@opensteer/channel-core";
import { commitPersonalMutation, wakeWatches, type PersonalMutation } from "./personal-mutation.js";
import {
  advancePersonalRunFinish,
  beginPersonalRunFinish,
  readFinishChildren,
} from "./personal-run-state.js";
import { interruptPersonalToolCalls } from "./personal-tool-calls.js";
import type { FinishIntent } from "./personal-state-schema.js";
import {
  publishExecutionInput,
  recordExecutionRunChange,
  transcriptRunColumns,
  updateExecutionThread,
  publishTranscriptRun,
} from "./execution-changes.js";
import { threadExecutionAdmitted } from "./resource-access.js";
import { sql } from "kysely";
import { recordPersonWaited } from "./run-visibility.js";
import { publishThreadSummary } from "./thread-status.js";
import { standingAutomations } from "./standing-automation.js";
import { recordAutomationFailure } from "./automation-failure-store.js";
import { refreshInputQueue } from "./waiting-inputs.js";
import { senderUnlinkedFailure } from "./bridge-admission.js";
import {
  OpensteerError,
  classifyHomeAuthFailure,
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  parseUsageLimitResetAt,
  runTerminationUnprovenCode,
  ReplyTargetSchema,
  type RequestCancellationReason,
  type RunId,
  type RunInterruptedCause,
  type RunAttemptId,
  type RunFailure,
  type MessageId,
} from "@opensteer/core";
import type { Kysely, Transaction } from "kysely";
import { ensureQueuedRun, inputPick } from "./thread-inbox.js";
import {
  isBatchedExecuteSteerPayload,
  isDeferredRestartPayload,
  sqlPayloadFlag,
} from "./steer-delivery.js";
import { jsonValue, type ChannelLinks } from "./store-primitives.js";
import { enqueueChannelConversationStatus, enqueueChannelReply } from "./channel-deliveries.js";
import { runAnswers, runReply, undeliveredRunAnswers } from "./run-reply.js";
import type { CommandRow, DatabaseSchema, RunRow, ThreadRow } from "./schema.js";
import { settleAssignmentAfterRun, threadHasPendingWork } from "./assignment-store.js";
import { endLiveExecutionNodes } from "./execution-nodes.js";
import { endOpenAttempts } from "./run-attempts.js";
import { runStopReason, runWasStopped } from "./run-grants.js";
import { isOfflineSettlement } from "./personal-transaction.js";
import { prepareRunReplacement, completeRunReplacement } from "./run-recovery.js";
import { pendingReplacementAttempt } from "./run-attempts.js";
interface FinalizeRunRequest {
  readonly requestCancellationReason?: RequestCancellationReason;
  readonly completedAt: Date;
  readonly expectedCommandId?: CommandRow["id"];
  readonly failure?: RunFailure;
  /** Preserve provider-session rotation when a broken-session failure is coerced to stopped. */
  readonly rotateBrokenSession?: boolean;
  /**
   * The Run was lost with nothing to show that its engine ended, so that engine may still be
   * writing the native session. The task goes on in a new one rather than write beside it.
   */
  readonly mayStillRun?: boolean;
  /** Caller has already proven the current attempt never reached a Runner (e.g. `provenNotStarted`, pre-handoff disconnect, or unconfirmed stop). */
  readonly currentAttemptUnsent?: boolean;
  readonly interruptedCause?: RunInterruptedCause;
  /** How a channel status message names the Thread it points at. */
  readonly links: ChannelLinks;
  /** The proof source determines both event authorship and execute receipt. */
  readonly source: "host" | "runner";
  readonly queuedInputCancellation: "activation-input" | "authority-cohort" | "seed-input";
  readonly runId: RunId;
  readonly status: "completed" | "failed" | "interrupted";
  readonly statement?: FinishIntent["statement"];
  readonly attemptId?: RunAttemptId;
}

/** The sole durable transition from a nonterminal Run to a terminal Run. */
export async function finalizeRunTransaction(
  transaction: Transaction<DatabaseSchema>,
  requested: FinalizeRunRequest,
): Promise<void> {
  if (requested.status === "failed" && !requested.failure) {
    throw new OpensteerError({
      code: "internal",
      message: "Failed Run has no failure record",
    });
  }
  const run = await transaction
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select([
      "runs.finishIntent",
      "runs.assignmentId",
      "runs.doneWhenFinished",
      "runs.bindingGeneration",
      "runs.environmentId",
      "runs.activationInputId",
      "runs.authoritySource",
      "runs.harnessInstanceId",
      "runs.id",
      "runs.maintenance",
      "runs.personWaited",
      "runs.providerSessionId",
      "runs.replyTarget",
      "runs.requestedBy",
      "runs.status as runStatus",
      "runs.threadId",
      "runs.seedInputId",
      "runs.turnReplyMessageId",
    ])
    .where("runs.id", "=", requested.runId)
    .forNoKeyUpdate("runs")
    .executeTakeFirst();
  if (!run || !["queued", "starting", "running", "waiting"].includes(run.runStatus)) return;
  const offline = isOfflineSettlement(transaction);
  if (!offline && run.finishIntent) return;
  if (requested.source === "host" && requested.status === "completed")
    throw new OpensteerError({
      code: "internal",
      message: "A Host cannot prove a successful Run completion",
    });
  // A Run someone stopped ended because they stopped it, whatever the Host or
  // Runner found first — unless its end could not be proven, which keeps the
  // containment hold until confirmed.
  const input: FinalizeRunRequest =
    requested.status === "failed" &&
    requested.failure?.code !== runTerminationUnprovenCode &&
    (await runWasStopped(transaction, run.id))
      ? stoppedOutcome(requested)
      : requested;
  const thread = await transaction
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", run.threadId)
    .where("removedAt", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow(
      () => new OpensteerError({ code: "not_found", message: "Task not found" }),
    );
  const children = offline
    ? undefined
    : await readFinishChildren(transaction, run.id, undefined, {
        runnerProvenExecute: input.source === "runner",
      });
  if (children && !children.hasMore)
    await lockRunProjectionRows(transaction, {
      threadIds: [run.threadId],
      runIds: [run.id],
      doneWhenFinished: run.doneWhenFinished,
      ...(input.expectedCommandId ? { commandIds: [input.expectedCommandId] } : {}),
    });
  if (input.expectedCommandId) {
    const command = await transaction
      .selectFrom("commands")
      .select(["runId", "status", "type"])
      .where("id", "=", input.expectedCommandId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !command ||
      command.runId !== run.id ||
      command.type !== "run.execute" ||
      command.status !== "dispatched"
    ) {
      return;
    }
  }
  const reply = input.status === "completed" ? await runReply(transaction, run) : null;
  if (!children) return finalizeRunOutcome(transaction, input, run, thread, null, null);
  return commitPersonalMutation(transaction, async (tx, mutation) => {
    if (!children.hasMore) {
      await settleFinishChildren(tx, mutation, run.id, input, children);
      await finalizeRunOutcome(tx, input, run, thread, reply?.id ?? null, mutation);
      mutation.react({
        type: "runFinished",
        runId: run.id,
        threadId: run.threadId,
        attemptId: input.attemptId ?? (await finishAttemptId(tx, run.id, run.bindingGeneration)),
        bindingGeneration: run.bindingGeneration,
        outcome: input.status,
      });
      return;
    }
    await beginPersonalRunFinish(tx, mutation, {
      runId: run.id,
      intent: {
        attemptId: input.attemptId ?? (await finishAttemptId(tx, run.id, run.bindingGeneration)),
        bindingGeneration: run.bindingGeneration,
        outcome: input.status,
        mode: input.source,
        completedAt: input.completedAt.toISOString(),
        replyMessageId: reply?.id ?? null,
        ...(input.failure ? { failure: input.failure } : {}),
        ...(input.rotateBrokenSession || input.mayStillRun ? { rotateBrokenSession: true } : {}),
        ...(input.currentAttemptUnsent ? { currentAttemptUnsent: true } : {}),
        ...(input.interruptedCause ? { interruptedCause: input.interruptedCause } : {}),
        ...(input.statement ? { statement: input.statement } : {}),
        ...(input.requestCancellationReason
          ? { requestCancellationReason: input.requestCancellationReason }
          : {}),
        queuedInputCancellation: input.queuedInputCancellation,
      },
    });
    await recordExecutionRunChange(tx, mutation, {
      runId: run.id,
      threadId: run.threadId,
      transition: "finishing",
    });
    return;
  });
}

async function finishAttemptId(
  tx: Transaction<DatabaseSchema>,
  runId: RunId,
  bindingGeneration: number | null,
) {
  if (bindingGeneration === null) return null;
  const attempt = await tx
    .selectFrom("runAttempts")
    .select("id")
    .where("runId", "=", runId)
    .where("bindingGeneration", "=", bindingGeneration)
    .limit(1)
    .executeTakeFirst();
  return attempt?.id ?? null;
}

export async function settleFinishChildren(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  runId: RunId,
  input: Pick<
    FinalizeRunRequest,
    "completedAt" | "source" | "requestCancellationReason" | "failure" | "currentAttemptUnsent"
  >,
  children: Awaited<ReturnType<typeof readFinishChildren>>,
  _recovering = false,
) {
  const runForSettlement =
    children.steers.length > 0 || children.commands.length > 0
      ? await tx
          .selectFrom("runs")
          .select("bindingGeneration")
          .where("id", "=", runId)
          .executeTakeFirstOrThrow()
      : undefined;
  for (const id of children.requests) {
    const request = await tx
      .updateTable("requests")
      .set({
        status: "cancelled",
        cancellationReason: input.requestCancellationReason ?? "run-ended",
        resolvedAt: input.completedAt,
        resolvedBy: null,
        responseCommandId: null,
      })
      .where("id", "=", id)
      .where("status", "=", "pending")
      .returning("responseCommandId")
      .executeTakeFirst();
    if (request) await refreshRequestState(tx, id);
  }
  if (children.commands.length)
    await tx
      .selectFrom("commands")
      .select("id")
      .where("id", "in", children.commands)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  if (children.steers.length) {
    await tx
      .selectFrom("threadInputs")
      .select("messageId")
      .where("messageId", "in", children.steers)
      .orderBy("messageId")
      .forNoKeyUpdate()
      .execute();
    await tx
      .selectFrom("messages")
      .select("id")
      .where("id", "in", children.steers)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  }
  const replacement = children.steers.length ? await pendingReplacementAttempt(tx, runId) : null;
  const currentAttempt =
    children.steers.length > 0 || children.commands.length > 0
      ? await tx
          .selectFrom("runAttempts")
          .select("dispatchedAt")
          .where("runId", "=", runId)
          .where("status", "=", "current")
          .executeTakeFirst()
      : undefined;
  const currentAttemptSent =
    !input.currentAttemptUnsent &&
    runForSettlement?.bindingGeneration != null &&
    currentAttempt?.dispatchedAt != null;
  const replacementSent =
    !input.currentAttemptUnsent &&
    runForSettlement?.bindingGeneration != null &&
    replacement?.dispatchedAt != null;
  const stoppedConversation =
    children.steers.length > 0 && (await stoppedConversationReply(tx, runId));
  for (const id of children.steers) {
    const current = await tx
      .selectFrom("threadInputs")
      .innerJoin("commands", "commands.id", "threadInputs.steerCommandId")
      .select([
        "commands.payload",
        "commands.status",
        "commands.type",
        "threadInputs.authoritySource",
        "threadInputs.policy",
        "threadInputs.state",
      ])
      .where("threadInputs.messageId", "=", id)
      .executeTakeFirst();
    if (!current) continue;
    const batched = current.type === "run.steer" && isBatchedExecuteSteerPayload(current.payload);
    const deferred = current.type === "run.restart" && isDeferredRestartPayload(current.payload);
    const delivered = current.type === "run.steer" && current.status === "succeeded";
    const unclaimed = deferred
      ? true
      : current.type === "run.restart"
        ? !replacementSent
        : batched
          ? !currentAttemptSent
          : current.status === "pending" || current.status === "failed";
    const unknown = current.state === "unknown" || (!delivered && !unclaimed);
    const requeue = current.policy === "queue" && unclaimed && !delivered && !unknown;
    const stopped =
      requeue && stoppedConversation && current.authoritySource.kind === "user-session";
    if (requeue && !stopped)
      await tx.updateTable("messages").set({ runId: null }).where("id", "=", id).execute();
    const row = await tx
      .updateTable("threadInputs")
      .set({
        ...(delivered
          ? { state: "delivered", deliveredAt: input.completedAt }
          : stopped
            ? { state: "cancelled", cancelReason: "stopped" }
            : requeue
              ? { state: "pending", runId: null, steerCommandId: null }
              : unknown
                ? { state: "unknown", cancelReason: null }
                : {
                    state: "cancelled",
                    cancelReason: "steer-not-delivered",
                  }),
        updatedAt: input.completedAt,
      })
      .where("messageId", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await publishExecutionInput(tx, row);
  }
  if (children.commands.length) {
    const unknownSteerCommand = currentAttemptSent
      ? sql<boolean>`type = 'run.steer' and (status = 'dispatched' or (status = 'pending' and ${sqlPayloadFlag("commands", "batchedInExecute", true)}))`
      : sql<boolean>`type = 'run.steer' and status = 'dispatched'`;
    await tx
      .updateTable("commands")
      .set((eb) => ({
        status:
          input.source === "runner"
            ? eb
                .case()
                .when("type", "=", "run.execute")
                .then("succeeded" as const)
                .when(unknownSteerCommand)
                .then("unknown" as const)
                .else("failed" as const)
                .end()
            : eb
                .case()
                .when(unknownSteerCommand)
                .then("unknown" as const)
                .else("failed" as const)
                .end(),
        lastError:
          input.failure && input.source === "host"
            ? jsonValue(input.failure)
            : sql`case when type = 'run.execute' and ${input.source} = 'runner' then null else
            '{"message":"The Run ended before control delivery was confirmed"}'::jsonb end`,
        updatedAt: input.completedAt,
      }))
      .where("id", "in", children.commands)
      // Unknown stays unknown unless the Runner itself proved `run.execute` ran.
      .where(
        sql<boolean>`not (status = 'unknown' and not (type = 'run.execute' and ${input.source} = 'runner'))`,
      )
      .execute();
  }
  await endLiveExecutionNodes(tx, { runId, endedAt: input.completedAt, ids: children.nodes });
  // The terminal outcome or replacement may still end an existing attempt.
  await tx
    .selectFrom("runAttempts")
    .select("id")
    .where("runId", "=", runId)
    .where("endedAt", "is", null)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (children.grants.length) {
    await tx
      .selectFrom("grants")
      .select("id")
      .where("id", "in", children.grants)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    await tx
      .updateTable("grants")
      .set({ revokedAt: input.completedAt, revokedReason: "superseded", status: "revoked" })
      .where("id", "in", children.grants)
      .execute();
  }
  await interruptPersonalToolCalls(tx, mutation, runId, children.tools, input.completedAt);
}

async function stoppedConversationReply(tx: Transaction<DatabaseSchema>, runId: RunId) {
  const stopped = await tx
    .selectFrom("commands")
    .select("id")
    .where("runId", "=", runId)
    .where("type", "=", "run.interrupt")
    .where(sql<string>`authority_source->>'kind'`, "=", "user-session")
    .limit(1)
    .executeTakeFirst();
  if (!stopped) return false;
  const run = await tx
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select(["threads.purpose", "runs.replyTarget"])
    .where("runs.id", "=", runId)
    .executeTakeFirstOrThrow();
  if (run.purpose === "voice") return true;
  if (run.replyTarget?.kind !== "channel") return false;
  // The person's own direct messages to a bridge only they may speak to.
  const conversation = await tx
    .selectFrom("bridgeConversations")
    .innerJoin("agentConnections", "agentConnections.id", "bridgeConversations.bridgeId")
    .select("bridgeConversations.id")
    .where(
      "bridgeConversations.id",
      "=",
      ChannelConversationIdSchema.parse(run.replyTarget.conversationId),
    )
    .where("bridgeConversations.conversationType", "=", "dm")
    .where("agentConnections.bridgeSenders", "=", "owner")
    .executeTakeFirst();
  return conversation !== undefined;
}

export function createRunFinishDrain(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  options: { readonly now: () => number; readonly onError: (error: unknown) => void },
) {
  let retries = new Map<RunId, number>();
  return async (): Promise<Date | null> => {
    const nextRetries = new Map<RunId, number>();
    let nextDue = Infinity;
    let after: RunId | undefined;
    const pageSize = 64;
    for (;;) {
      const page = await database
        .selectFrom("runs")
        .select("id")
        .where("finishIntent", "is not", null)
        .$if(after !== undefined, (query) => query.where("id", ">", after!))
        .orderBy("id")
        .limit(pageSize)
        .execute();
      for (const { id } of page) {
        let due = retries.get(id) ?? 0;
        if (due <= options.now()) {
          try {
            await drainRunFinish(database, links, id);
            retries.delete(id);
            continue;
          } catch (error) {
            due = options.now() + 5_000;
            retries.set(id, due);
            options.onError(error);
          }
        }
        nextRetries.set(id, due);
        nextDue = Math.min(nextDue, due);
      }
      if (page.length < pageSize) break;
      after = page.at(-1)!.id;
    }
    retries = nextRetries;
    return Number.isFinite(nextDue) ? new Date(nextDue) : null;
  };
}

export async function drainRunFinish(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  runId: RunId,
) {
  let result: "more" | "settled";
  do {
    result = await commitPersonalMutation(database, async (tx, mutation) => {
      const run = await tx
        .selectFrom("runs")
        .selectAll()
        .where("id", "=", runId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!run?.finishIntent) return "settled";
      const thread = await tx
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", run.threadId)
        .where("removedAt", "is", null)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow(
          () => new OpensteerError({ code: "not_found", message: "Task not found" }),
        );
      const request = (intent: FinishIntent): FinalizeRunRequest => ({
        status: intent.outcome,
        completedAt: new Date(intent.completedAt),
        runId,
        links,
        queuedInputCancellation: intent.queuedInputCancellation ?? "seed-input",
        source:
          (intent.mode ?? (intent.statement ? "runner" : "host")) === "runner" ? "runner" : "host",
        ...(intent.failure ? { failure: intent.failure } : {}),
        ...(intent.rotateBrokenSession ? { rotateBrokenSession: true } : {}),
        ...(intent.currentAttemptUnsent ? { currentAttemptUnsent: true } : {}),
        ...(intent.interruptedCause ? { interruptedCause: intent.interruptedCause } : {}),
        ...(intent.requestCancellationReason
          ? { requestCancellationReason: intent.requestCancellationReason }
          : {}),
      });
      return advancePersonalRunFinish(tx, mutation, runId, {
        settle: async (children, intent) => {
          if (!children.hasMore)
            await lockRunProjectionRows(tx, { threadIds: [run.threadId], runIds: [runId] });
          await settleFinishChildren(
            tx,
            mutation,
            runId,
            request(intent),
            children,
            intent.mode === "recovery",
          );
        },
        finalize: async (intent) => {
          if (intent.mode === "steer" || intent.mode === "recovery") {
            if (!intent.attemptId) throw new Error("A replacement must name the old attempt");
            if (intent.bindingGeneration !== run.bindingGeneration)
              throw new Error("The finishing Run changed bindings");
            const replacement = await prepareRunReplacement(tx, run, intent.attemptId, intent.mode);
            if (replacement === "refused") {
              // A steer settled only the old attempt. Finish the whole Run,
              // including unsent inputs, before recording its original receipt.
              await tx
                .updateTable("runs")
                .set({
                  finishIntent: {
                    ...intent,
                    mode: intent.mode === "steer" ? "runner" : "host",
                    interruptedCause: "lease-lost",
                  },
                })
                .where("id", "=", runId)
                .execute();
              return "more" as const;
            }
            return completeRunReplacement(
              tx,
              mutation,
              run,
              replacement,
              new Date(intent.completedAt),
            );
          } else {
            return finalizeRunOutcome(
              tx,
              request(intent),
              { ...run, runStatus: run.status },
              thread,
              intent.replyMessageId,
              mutation,
            );
          }
        },
      });
    });
  } while (result === "more");
}

async function finalizeRunOutcome(
  transaction: Transaction<DatabaseSchema>,
  requested: FinalizeRunRequest,
  run: Pick<
    RunRow,
    | "assignmentId"
    | "doneWhenFinished"
    | "bindingGeneration"
    | "activationInputId"
    | "authoritySource"
    | "harnessInstanceId"
    | "id"
    | "maintenance"
    | "personWaited"
    | "providerSessionId"
    | "replyTarget"
    | "requestedBy"
    | "threadId"
    | "seedInputId"
    | "turnReplyMessageId"
  > & { runStatus: RunRow["status"] },
  thread: import("./schema.js").ThreadRow,
  replyId: import("@opensteer/core").MessageId | null,
  mutation: PersonalMutation | null,
): Promise<void> {
  const offline = mutation === null;
  // What a Runner says ended its Run stands; otherwise the stops that ended it
  // say why, as one fact every surface reads.
  const stop =
    requested.status === "interrupted" && !requested.interruptedCause
      ? await runStopReason(transaction, run.id)
      : {};
  const input: FinalizeRunRequest = stop.failure
    ? { ...requested, status: "failed", failure: stop.failure }
    : requested;
  const interruptedCause =
    input.status === "interrupted" ? (input.interruptedCause ?? stop.cause) : undefined;
  // A person who started this from a channel never sees the Thread, so how it
  // ended has to reach them where they wrote: the Run's reply when it
  // completed, which is all they are sent of what the agent wrote, and a
  // notice when it did not.
  const replyTarget = run.replyTarget ? ReplyTargetSchema.parse(run.replyTarget) : null;
  if (replyTarget?.kind === "channel" && input.status === "completed") {
    const answers = replyId
      ? await runAnswers(transaction, run, { terminalMessageId: replyId })
      : [];
    // Skip any answers the channel already heard when an earlier turn ended in the background.
    const pending = await undeliveredRunAnswers(transaction, answers, run.turnReplyMessageId);
    for (const reply of pending) {
      await enqueueChannelReply(transaction, {
        content: reply.content,
        conversationId: replyTarget.conversationId,
        links: input.links,
        messageId: reply.id,
        threadId: run.threadId,
      });
    }
  } else if (
    replyTarget?.kind === "channel" &&
    // A message whose sender stopped being "me" ends without a word to the chat.
    input.failure?.message !== senderUnlinkedFailure &&
    // A Run that handed its turn to the person waits on their answer, not a restart.
    interruptedCause !== "request-hold"
  ) {
    const threadUrl = input.links.threadUrl(run.threadId);
    await enqueueChannelConversationStatus(transaction, {
      conversationId: replyTarget.conversationId,
      text:
        input.status === "failed"
          ? input.failure?.code === runTerminationUnprovenCode
            ? `Opensteer could not confirm this Run stopped. Something from this Run may still be running on that device. Open the task in Opensteer: ${threadUrl}`
            : `Something went wrong and the agent could not finish. ${failureSummary(input.failure)} Open the task in Opensteer: ${threadUrl}`
          : interruptedCause === "engine-retired"
            ? `This Run was cut short: Opensteer had to end its shared engine to make sure another task had stopped; it will start again when work next needs it. What it was doing at that moment may not have finished; send a message to continue. Open the task in Opensteer: ${threadUrl}`
            : `The agent was stopped. Open the task in Opensteer: ${threadUrl}`,
    });
  }
  const personWaited = run.personWaited || (await recordPersonWaited(transaction, run.id));
  if (run.runStatus !== "queued") {
    const rotateBrokenSession =
      input.rotateBrokenSession === true ||
      input.mayStillRun === true ||
      (input.status === "failed" && input.failure?.code === harnessSessionBrokenFailureCode);
    const sessionUpdate = {
      status: (input.status === "failed" || rotateBrokenSession ? "broken" : "ready") as
        "broken" | "ready",
      updatedAt: input.completedAt,
      ...(offline && run.bindingGeneration !== null
        ? {
            bindingGeneration: sql<number>`binding_generation + 1`,
            leaseExpiresAt: null,
            leaseTokenHash: null,
            runnerId: null,
            runnerBootId: null,
          }
        : {}),
    };
    if (rotateBrokenSession) {
      const retired = await transaction
        .updateTable("providerSessions")
        .set({ ...sessionUpdate, active: false })
        .where("id", "=", run.providerSessionId)
        .where("active", "=", true)
        .returning([
          "continuationIdentity",
          "harnessInstanceId",
          "personLineage",
          "personalContext",
        ])
        .executeTakeFirst();
      if (retired) {
        await transaction
          .insertInto("providerSessions")
          .values({
            active: true,
            bindingGeneration: 0,
            continuationIdentity:
              retired.continuationIdentity === null
                ? null
                : jsonValue(retired.continuationIdentity),
            createdAt: input.completedAt,
            harnessInstanceId: retired.harnessInstanceId,
            id: createId("providerSession"),
            leaseExpiresAt: null,
            leaseTokenHash: null,
            personLineage: retired.personLineage,
            personalContext: retired.personalContext,
            providerSessionReference: null,
            runnerBootId: null,
            runnerId: null,
            stateLayout: "session",
            status: "starting",
            threadId: run.threadId,
            updatedAt: input.completedAt,
          })
          .executeTakeFirstOrThrow();
      } else {
        await transaction
          .updateTable("providerSessions")
          .set(sessionUpdate)
          .where("id", "=", run.providerSessionId)
          .execute();
      }
    } else {
      await transaction
        .updateTable("providerSessions")
        .set(sessionUpdate)
        .where("id", "=", run.providerSessionId)
        .execute();
    }
  }
  // A queued Run whose end is unproven may have started after all: what it would have taken
  // may have been taken, so it is neither cancelled nor offered again.
  const queuedOutcome = outcomeUnproven(input)
    ? ({ cancelReason: null, state: "unknown", updatedAt: input.completedAt } as const)
    : ({
        cancelReason:
          input.queuedInputCancellation === "authority-cohort"
            ? "execution-authority-unavailable"
            : "run-ended-before-start",
        state: "cancelled",
        updatedAt: input.completedAt,
      } as const);
  const keepAssignmentReturn =
    !offline &&
    input.status === "interrupted" &&
    input.currentAttemptUnsent === true &&
    input.queuedInputCancellation === "activation-input" &&
    !run.assignmentId &&
    run.authoritySource.kind === "platform" &&
    run.authoritySource.cause === "assignment-result";
  const cancelled =
    run.runStatus === "queued"
      ? await transaction
          .updateTable("threadInputs")
          .set(queuedOutcome)
          .where("threadId", "=", run.threadId)
          .where("policy", "!=", "report")
          .$if(input.queuedInputCancellation === "authority-cohort", (query) =>
            query.where("requestedBy", "=", run.requestedBy),
          )
          .$if(input.queuedInputCancellation === "seed-input", (query) =>
            query.where("messageId", "=", run.seedInputId),
          )
          .$if(input.queuedInputCancellation === "activation-input", (query) =>
            query.where("messageId", "=", run.activationInputId),
          )
          .$if(keepAssignmentReturn, (query) => query.where("messageId", "!=", run.seedInputId))
          .where("state", "=", "pending")
          .returningAll()
          .execute()
      : await transaction
          .updateTable("threadInputs")
          .set({
            cancelReason: "run-ended-before-start",
            state: "cancelled",
            updatedAt: input.completedAt,
          })
          .where("runId", "=", run.id)
          .where("policy", "!=", "report")
          .where("steerCommandId", "is", null)
          .$if(keepAssignmentReturn, (query) => query.where("messageId", "!=", run.seedInputId))
          .where("state", "=", "claimed")
          .returningAll()
          .execute();
  if (run.runStatus === "queued") {
    cancelled.push(
      ...(await transaction
        .updateTable("threadInputs")
        .set(queuedOutcome)
        .where("runId", "=", run.id)
        .where("policy", "!=", "report")
        .where("steerCommandId", "is", null)
        .$if(keepAssignmentReturn, (query) => query.where("messageId", "!=", run.seedInputId))
        .where("state", "=", "claimed")
        .returningAll()
        .execute()),
    );
  }
  if (run.runStatus !== "queued" && input.queuedInputCancellation === "activation-input") {
    cancelled.push(
      ...(await transaction
        .updateTable("threadInputs")
        .set({
          cancelReason: "run-ended-before-start",
          state: "cancelled",
          updatedAt: input.completedAt,
        })
        .where("messageId", "=", run.activationInputId)
        .$if(keepAssignmentReturn, (query) => query.where("messageId", "!=", run.seedInputId))
        .where("state", "=", "pending")
        .returningAll()
        .execute()),
    );
  }
  const keptReturn = keepAssignmentReturn
    ? await transaction
        .updateTable("threadInputs")
        .set({
          cancelReason: null,
          // A queue that goes on after the Stop, as a chat's does, would start it again at once: there
          // the task reads it with its next message (`deliverAssignmentReturnTransaction`).
          ...(thread.inputQueuePaused ? {} : { policy: "report" as const }),
          runId: null,
          state: "pending",
          steerCommandId: null,
          updatedAt: input.completedAt,
        })
        .where("messageId", "=", run.seedInputId)
        .where("policy", "=", "queue")
        .where("state", "in", ["pending", "claimed"])
        .where((eb) => eb.or([eb("runId", "is", null), eb("runId", "=", run.id)]))
        .returningAll()
        .executeTakeFirst()
    : undefined;
  if (keptReturn)
    await transaction
      .updateTable("messages")
      .set({ runId: null })
      .where("id", "=", keptReturn.messageId)
      .execute();
  // A terminal event without a start receipt cannot prove whether the provider
  // saw the frozen reports. Retain that uncertainty; only later real work may
  // deliver them again, with the same IDs and the old snapshot still on its Run.
  // Evaluating admission inline inside the SET clause avoids an extra round-trip
  // whenever the Run has no claimed report inputs (the common case).
  const reportAuthorityCurrent = sql<boolean>`exists (
    select 1 from threads
    where threads.id = ${run.threadId}
      and ${threadExecutionAdmitted(run.requestedBy)}
  )`;
  const unconfirmedReports = await transaction
    .updateTable("threadInputs")
    .set({
      cancelReason: sql<
        string | null
      >`case when ${reportAuthorityCurrent} then cancel_reason else 'execution-authority-unavailable' end`,
      state: sql<
        "unknown" | "cancelled"
      >`case when ${reportAuthorityCurrent} then 'unknown' else 'cancelled' end`,
      updatedAt: input.completedAt,
    })
    .where("runId", "=", run.id)
    .where("policy", "=", "report")
    .where("state", "=", "claimed")
    .returningAll()
    .execute();
  for (const row of [...cancelled, ...unconfirmedReports])
    await publishExecutionInput(transaction, row);
  let normalizedFailure: RunFailure | null =
    input.status === "failed" && input.failure
      ? input.failure.code === harnessUsageLimitFailureCode && !input.failure.usageLimitResetAt
        ? (() => {
            const parsedReset = parseUsageLimitResetAt(
              input.failure.message,
              input.completedAt.getTime(),
            );
            return parsedReset
              ? { ...input.failure, usageLimitResetAt: parsedReset }
              : input.failure;
          })()
        : input.failure
      : null;
  // A limit that has ended lets the task go on at once. Past the limit on that, its end is unknown.
  if (
    normalizedFailure?.code === harnessUsageLimitFailureCode &&
    normalizedFailure.usageLimitResetAt &&
    Date.parse(normalizedFailure.usageLimitResetAt) <= input.completedAt.getTime() &&
    (await immediateRepeatsSpent(transaction, run.id))
  )
    normalizedFailure = { ...normalizedFailure, usageLimitResetAt: null };
  if (
    normalizedFailure &&
    !personWaited &&
    (await failedSoBefore(transaction, run.id, normalizedFailure))
  )
    normalizedFailure = { ...normalizedFailure, repeated: true };
  const finalizedRun = await transaction
    .updateTable("runs")
    .set({
      completedAt: input.completedAt,
      terminalReplyMessageId: replyId,
      ...(mutation ? { revision: mutation.sequence } : {}),
      failure: normalizedFailure ? jsonValue(normalizedFailure) : null,
      interruptedCause: interruptedCause ?? null,
      startHoldReason: null,
      providerRetry: null,
      status: input.status,
    })
    .where("id", "=", run.id)
    .returning(transcriptRunColumns)
    .executeTakeFirstOrThrow();
  if (keptReturn) await publishExecutionInput(transaction, keptReturn);
  if (!run.maintenance) mutation?.ownWorkChanged(run.threadId);
  const unproven = input.status === "failed" && input.failure?.code === runTerminationUnprovenCode;
  if (unproven) {
    await transaction
      .updateTable("threads")
      .set({ unconfirmedStopRunId: run.id })
      .where("id", "=", run.threadId)
      .execute();
    if (!offline) await wakeWatches(transaction, thread.environmentId);
  }
  if (mutation) deleteTerminalRunReceipts(transaction, mutation, run.id);
  if (run.assignmentId) {
    const recovering =
      !offline &&
      normalizedFailure?.code === harnessUsageLimitFailureCode &&
      thread.harnessInstanceId === run.harnessInstanceId &&
      (await scheduleDelegatedRecovery(transaction, thread, finalizedRun));
    await settleAssignmentAfterRun(transaction, {
      recovering,
      assignmentId: run.assignmentId,
      failureSummary: input.status === "failed" ? failureSummary(input.failure) || null : null,
      finishedAt: input.completedAt,
      run: {
        id: run.id,
        threadId: run.threadId,
      },
      status: unproven ? "unknown" : input.status,
    });
  }
  if (run.doneWhenFinished) {
    await transaction
      .updateTable("runs")
      .set({
        doneWhenFinished: false,
      })
      .where("id", "=", run.id)
      .execute();
    if (
      thread.doneAt === null &&
      // Set up after the agent asked for Done: it keeps running, so its task stays open.
      (await standingAutomations(transaction, run.threadId)).length === 0 &&
      !(await threadHasPendingWork(transaction, run.threadId))
    ) {
      const doneAt = input.completedAt;
      const updated = await transaction
        .updateTable("threads")
        .set({
          doneAt,
          doneReason: null,
          doneBy: "agent",
          pinned: false,
          ...(Object.hasOwn(thread, "snoozedUntil") ? { snoozedUntil: null } : {}),
          inputQueuePaused: false,
          inputQueuePausedBy: null,
          limitRecovery: null,
        })
        .where("id", "=", run.threadId)
        .where("doneAt", "is", null)
        .executeTakeFirst();
      if (updated.numUpdatedRows > 0n) {
        thread.doneAt = doneAt;
        thread.doneReason = null;
        thread.doneBy = "agent";
        if (Object.hasOwn(thread, "snoozedUntil")) thread.snoozedUntil = null;
        thread.inputQueuePaused = false;
        if (!offline) await publishThreadSummary(transaction, run.threadId);
        if (!offline) await stopBackgroundWorkInTransaction(transaction, [run.threadId]);
      }
    }
  }

  if (!offline) {
    // Losing an engine ends its Run, never the task's queue. Only Stop pauses
    // it for the person. A usage limit holds the backlog to spare an empty account.
    const limited =
      normalizedFailure?.code === harnessUsageLimitFailureCode &&
      !run.maintenance &&
      thread.purpose !== "voice" &&
      !thread.chat &&
      !thread.doneAt &&
      !thread.inputQueuePaused;
    const next = await ensureQueuedRun(
      transaction,
      thread,
      limited ? { exhaustedAccount: run.harnessInstanceId } : {},
    );
    if (
      limited &&
      (next.run === null || next.run.harnessInstanceId === run.harnessInstanceId) &&
      // A wake that comes before the reset must wait even if the queue was empty.
      ((!run.assignmentId &&
        thread.harnessInstanceId === run.harnessInstanceId &&
        normalizedFailure?.usageLimitResetAt &&
        Date.parse(normalizedFailure.usageLimitResetAt) > Date.now()) ||
        (await waitsForAccount(transaction, thread, run.harnessInstanceId)))
    ) {
      await transaction
        .updateTable("threads")
        .set({
          inputQueuePaused: true,
          inputQueuePausedBy: null,
          updatedAt: input.completedAt,
        })
        .where("id", "=", run.threadId)
        .execute();
      thread.inputQueuePaused = true;
      await refreshInputQueue(transaction, run.threadId);
    }
    await updateExecutionThread(transaction, run.threadId, input.completedAt);
    if (input.status === "failed" && input.failure?.code === harnessUsageLimitFailureCode)
      await recordExecutionRunChange(transaction, mutation, {
        harnessInstanceId: run.harnessInstanceId,
        runId: run.id,
        threadId: run.threadId,
        transition: "usage-limit",
      });
    await publishTranscriptRun(transaction, mutation, run.id, finalizedRun);
    if (input.status === "failed" && !run.maintenance && !run.assignmentId)
      await reportFailedWake(transaction, thread, run, normalizedFailure);
  }
  // Nodes and attempts rank last; the Run's lock already orders these writes.
  // When `!offline`, `settleFinishChildren` already locked every open attempt in ID order.
  await endOpenAttempts(transaction, run.id, input.status, { locked: !offline });
}

/** Whether a message that waits here would run on this account. */
async function waitsForAccount(
  transaction: Transaction<DatabaseSchema>,
  thread: ThreadRow,
  account: ThreadRow["harnessInstanceId"],
): Promise<boolean> {
  const waiting = await transaction
    .selectFrom("threadInputs")
    .select(["execution", "authoritySource"])
    .where("threadId", "=", thread.id)
    .where("state", "=", "pending")
    .where("policy", "in", ["queue", "steer"])
    .execute();
  for (const input of waiting) {
    const pick = await inputPick(transaction, thread, input);
    if ((pick?.harnessInstanceId ?? thread.harnessInstanceId) === account) return true;
  }
  return false;
}

const quietUsageLimitMs = 24 * 60 * 60 * 1_000;

/** The Run before failed the same way, which was said then: an unproven stop never is (`runNewsAt`). */
async function failedSoBefore(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  { code }: RunFailure,
): Promise<boolean> {
  const previous = await transaction
    .selectFrom("runs as run")
    .innerJoin("runs as previous", "previous.threadId", "run.threadId")
    .select(["previous.status", "previous.failure"])
    .where("run.id", "=", runId)
    .where("previous.maintenance", "is", null)
    .whereRef("previous.runOrdinal", "<", "run.runOrdinal")
    .orderBy("previous.runOrdinal", "desc")
    .limit(1)
    .executeTakeFirst();
  return (
    code !== runTerminationUnprovenCode &&
    previous?.status === "failed" &&
    previous.failure?.code === code
  );
}

/**
 * An automation's own task is off the task list and alerts nobody, and its script succeeded once it
 * woke the agent. So a wake that fails is reported as a failing script is: to the task above, and
 * once until a wake works again. Not reported are a usage limit that ends by itself within a day, and
 * a lost AI sign-in, which the person is asked for and the task above may lack too. A weekly limit
 * can leave the work undone for days, so that one is told.
 */
async function reportFailedWake(
  transaction: Transaction<DatabaseSchema>,
  thread: Pick<ThreadRow, "id" | "parentThreadId">,
  run: { readonly seedInputId: MessageId },
  failure: RunFailure | null,
): Promise<void> {
  if (
    thread.parentThreadId === null ||
    (failure?.code === harnessUsageLimitFailureCode &&
      failure.usageLimitResetAt &&
      Date.parse(failure.usageLimitResetAt) - Date.now() <= quietUsageLimitMs) ||
    (failure && classifyHomeAuthFailure(failure.code, failure.message))
  )
    return;
  const [automation] = await standingAutomations(transaction, thread.id);
  if (!automation) return;
  // The notice itself says whether this streak was told: a failure that was not reported, or not
  // for the task above, silences nothing that comes after it.
  const { rows } = await sql<{ personAsked: boolean; told: boolean }>`select
    exists (select 1 from messages seed
      where seed.id = ${run.seedInputId} and seed.author->>'kind' = 'human') as "personAsked",
    exists (select 1 from automation_failure_notices notice
      join triggers on triggers.id = notice.trigger_id
      where triggers.anchor_thread_id = ${thread.id} and notice.reason = 'started-failing'
        and notice.occurrence_id is null and notice.activation_id is null
        and notice.created_at > coalesce((select max(worked.created_at) from runs worked
          where worked.thread_id = ${thread.id} and worked.status = 'completed'
            and worked.maintenance is null), '-infinity')) as told`.execute(transaction);
  // The person hears of the work they asked for themselves.
  if (rows[0]!.personAsked || rows[0]!.told) return;
  await recordAutomationFailure(transaction, {
    detail: `The agent it woke could not finish. ${failureSummary(failure ?? undefined)}`,
    reason: "started-failing",
    triggerId: automation.id,
  });
}

/** One sentence a person can act on, never a stack trace. */
export function failureSummary(failure: RunFailure | undefined): string {
  const message = failure?.message.trim() ?? "";
  if (message.length === 0) return "";
  const sentence = message.length > 240 ? `${message.slice(0, 239).trimEnd()}\u2026` : message;
  return /[.!?\u2026]$/u.test(sentence) ? sentence : `${sentence}.`;
}
/**
 * The Host ends a Run without knowing that it ended: its engine may still be running where it
 * was. The Run holds its task (`unconfirmedStopRunId`) until its computer proves the stop.
 */
function outcomeUnproven(input: FinalizeRunRequest): boolean {
  return (
    input.source === "host" &&
    input.status === "failed" &&
    input.failure?.code === runTerminationUnprovenCode
  );
}
function stoppedOutcome(requested: FinalizeRunRequest): FinalizeRunRequest {
  const { failure, ...stopped } = requested;
  return {
    ...stopped,
    status: "interrupted",
    ...(failure?.code === harnessSessionBrokenFailureCode ? { rotateBrokenSession: true } : {}),
  };
}

export async function endStoppedUnconfirmedRun(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly links: ChannelLinks;
    readonly runId: RunId;
  },
): Promise<void> {
  await finalizeRunTransaction(transaction, {
    completedAt: new Date(),
    currentAttemptUnsent: true,
    links: input.links,
    queuedInputCancellation: "activation-input",
    runId: input.runId,
    source: "host",
    status: "interrupted",
  });
}
