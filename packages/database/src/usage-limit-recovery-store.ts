import {
  findModel,
  OpensteerError,
  MAX_USAGE_LIMIT_OVERDUE_ARM_MS,
  createId,
  defaultUsageLimitRecoveryPolicy,
  harnessUsageLimitFailureCode,
  usageLimitContinuationCause,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunFailure,
  type RunId,
  type Sequence,
  type Thread,
  type ThreadId,
  type ThreadLimitRecovery,
  type UsageLimitRecoveryPolicy,
  type UserId,
} from "@opensteer/core";
import {
  usageLimitResumesAt,
  usageResetGraceMs,
  type HarnessObservedUsage,
} from "@opensteer/protocol";
import { sql, type Expression, type Kysely, type Transaction } from "kysely";
import { isDeepStrictEqual } from "node:util";
import { getHarnessCatalog } from "./harness-store.js";
import { assertPersonMayContinue } from "./resource-access.js";
import type { DatabaseSchema, RunRow, ThreadRow } from "./schema.js";
import { readMainComputer } from "./main-computer-store.js";
import { commitPersonalMutation, type PersonalMutation } from "./personal-mutation.js";
import { publishTranscriptRun } from "./execution-changes.js";
import {
  findCommandByIdempotency,
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  principalIdForUser,
  stoppedFromChat,
} from "./store-primitives.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  assertThreadCaller,
  callerAuthoritySource,
  lockThreadCaller,
  type ThreadCallerAuthority,
} from "./thread-caller.js";
import { ensureQueuedRun, enqueueThreadInputInTransaction } from "./thread-inbox.js";
import {
  threadContinuationIdentitySelection,
  threadFromRow,
  threadPendingRequestsSelection,
  threadProviderSessionSelection,
  threadVisitSelection,
} from "./thread-row-mappers.js";
import { settleAssignmentAfterRun } from "./assignment-store.js";
import {
  limitRecoveryFor,
  projectThreadState,
  publishRunQueue,
  threadMutationHead,
} from "./thread-status.js";
import { standingAutomationOf } from "./standing-automation.js";
import { refreshInputQueue } from "./waiting-inputs.js";

/** A task stopped on a usage limit with a known reset. */
export interface LimitRecoveryCandidate {
  readonly threadId: ThreadId;
  readonly requestedBy: UserId;
  readonly latestRunId: RunId;
  readonly latestRunDispatchedAt: Date;
  readonly usageLimitResetAt: Date;
  readonly limitRecovery: ThreadLimitRecovery | null;
  readonly parentThreadId: ThreadId | null;
  /** An automation's own task, which that automation wakes with nobody asking (`wakesItself`). */
  readonly wakesItself: boolean;
}

export interface LimitRecoveryCandidatesSnapshot {
  readonly policy: UsageLimitRecoveryPolicy;
  readonly candidates: readonly LimitRecoveryCandidate[];
}

type Tx = Transaction<DatabaseSchema>;

/** One failed Run goes on once, whoever asks: the person, the schedule, or an account switch. */
export const usageLimitResumeKey = (runId: RunId) => `usage-limit-resume:${runId}`;

/** Marks schedules armed by the standing preference so turning it off disarms only those. */
export const autoUsageLimitRecoveryRequestId = "auto";

/**
 * Marks the schedule of an automation's own task. The automation is the go-ahead, so the standing
 * preference about the person's own tasks neither makes nor undoes it.
 */
export const automationUsageLimitRecoveryRequestId = "automation";

/** Under another task, and woken by an automation of its own that is active. */
const wakesItself = (threadId: Expression<ThreadId> | ThreadId) =>
  sql<boolean>`exists (
    select 1 from threads own join triggers on triggers.anchor_thread_id = own.id
    where own.id = ${threadId} and own.parent_thread_id is not null
      and ${standingAutomationOf(sql.ref("own.id"))})`;

async function readUsageLimitRecoveryPolicy(
  database: Kysely<DatabaseSchema> | Tx,
  options?: { readonly lock?: "share" },
): Promise<UsageLimitRecoveryPolicy> {
  const query = database
    .selectFrom("personalSettings")
    .select("usageLimitRecovery")
    .where("singletonKey", "=", "personal");
  const settings = await (options?.lock === "share" ? query.forShare() : query).executeTakeFirst();
  return settings?.usageLimitRecovery ?? defaultUsageLimitRecoveryPolicy;
}

/**
 * Locks the failed Run, then its task (a Run ranks before its task in `lock-order.ts`), and reads
 * both. Null once the task no longer waits on that Run's limit: a newer Run, another AI account,
 * an open request, or a finished task.
 */
async function lockLimitedThread(
  tx: Tx,
  input: { readonly threadId: ThreadId; readonly runId: RunId },
): Promise<{
  readonly thread: ThreadRow;
  readonly run: Pick<
    RunRow,
    "id" | "failure" | "createdAt" | "assignmentId" | "completedAt" | "threadId"
  > & {
    readonly dispatchedAt: Date | null;
  };
} | null> {
  await tx
    .selectFrom("runs")
    .select("id")
    .where("id", "=", input.runId)
    .where("threadId", "=", input.threadId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  const thread = await tx
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", input.threadId)
    .where("removedAt", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (
    !thread ||
    thread.doneAt !== null ||
    thread.status !== "failed" ||
    thread.failureCode !== harnessUsageLimitFailureCode ||
    thread.pendingRequestCount > 0
  )
    return null;
  const run = await tx
    .selectFrom("runs")
    .select((eb) => [
      "id",
      "threadId",
      "assignmentId",
      "completedAt",
      "failure",
      "harnessInstanceId",
      "createdAt",
      eb
        .selectFrom("runAttempts")
        .select((attemptEb) => attemptEb.fn.max("dispatchedAt").as("dispatchedAt"))
        .whereRef("runAttempts.runId", "=", "runs.id")
        .as("dispatchedAt"),
    ])
    .where("threadId", "=", thread.id)
    .orderBy("runOrdinal", "desc")
    .limit(1)
    .executeTakeFirstOrThrow();
  return run.id === input.runId && run.harnessInstanceId === thread.harnessInstanceId
    ? { thread, run }
    : null;
}

/** Records when the limit that stopped this Run ends, for its turn, its task and the scheduler. */
async function recordUsageLimitReset(
  tx: Tx,
  mutation: PersonalMutation,
  { thread, run }: NonNullable<Awaited<ReturnType<typeof lockLimitedThread>>>,
  resetAt: string | null,
): Promise<void> {
  await tx
    .updateTable("runs")
    .set({ failure: jsonValue({ ...run.failure!, usageLimitResetAt: resetAt }) })
    .where("id", "=", run.id)
    .execute();
  await publishTranscriptRun(tx, mutation, run.id);
  await projectThreadState(tx, thread.id, new Date(), true);
  mutation.react({ type: "usageLimitRecoveryChanged" });
}

/** Ends the limit that stopped this Run at `endedAt`, for a schedule that waits on it too. */
async function endUsageLimit(
  tx: Tx,
  mutation: PersonalMutation,
  limited: NonNullable<Awaited<ReturnType<typeof lockLimitedThread>>>,
  endedAt: Date,
): Promise<void> {
  const { limitRecovery } = limited.thread;
  const resetAt = endedAt.toISOString();
  if (limitRecovery?.autoResume)
    await tx
      .updateTable("threads")
      .set({ limitRecovery: jsonValue<ThreadLimitRecovery>({ ...limitRecovery, resetAt }) })
      .where("id", "=", limited.thread.id)
      .execute();
  await recordUsageLimitReset(tx, mutation, limited, resetAt);
}

/** How many times in a row a task goes on at once after a limit that had ended when it was met. */
const maxImmediateRepeats = 2;

/**
 * Whether the Runs right before this one were all stopped by limits that had ended by the time the
 * Host recorded them, as many as may be repeated at once. A Run that ended otherwise, a limit with
 * a later or no known reset, and a sign-in, which dates the reset after the failure, start anew.
 */
export async function immediateRepeatsSpent(tx: Tx, runId: RunId): Promise<boolean> {
  const previous = await tx
    .selectFrom("runs as run")
    .innerJoin("runs as previous", "previous.threadId", "run.threadId")
    .select(["previous.status", "previous.failure", "previous.completedAt"])
    .where("run.id", "=", runId)
    .where("previous.maintenance", "is", null)
    .whereRef("previous.runOrdinal", "<", "run.runOrdinal")
    .orderBy("previous.runOrdinal", "desc")
    .limit(maxImmediateRepeats)
    .execute();
  return (
    previous.length === maxImmediateRepeats &&
    previous.every(
      ({ completedAt, failure, status }) =>
        status === "failed" &&
        failure?.code === harnessUsageLimitFailureCode &&
        failure.usageLimitResetAt &&
        completedAt &&
        Date.parse(failure.usageLimitResetAt) <= completedAt.getTime(),
    )
  );
}

/** How long a Runner may take to send a failure once it has dated it. */
const reportDelayMs = 5_000;

/**
 * A Runner says that a limit has ended by dating its reset to the moment it reports the failure.
 * Both times are from the Runner's clock, so they are compared with each other only, and the end
 * is kept as `now`, on the Host's clock, which also dates the dispatch and the schedule.
 */
export function usageLimitFailureOnHostClock<Failure extends RunFailure>(
  failure: Failure,
  emittedAt: string,
  now: Date,
): Failure {
  if (failure.code !== harnessUsageLimitFailureCode || !failure.usageLimitResetAt) return failure;
  const endedFor = Date.parse(emittedAt) - Date.parse(failure.usageLimitResetAt);
  return endedFor >= 0 && endedFor <= reportDelayMs
    ? { ...failure, usageLimitResetAt: now.toISOString() }
    : failure;
}

const runDispatchedMs = (run: { readonly dispatchedAt: Date | null; readonly createdAt: Date }) =>
  (run.dispatchedAt ?? run.createdAt).getTime();

/** A parent must not receive a terminal result in the gap before the scheduler runs. */
export async function scheduleDelegatedRecovery(
  tx: Tx,
  thread: ThreadRow,
  run: Pick<RunRow, "id" | "createdAt" | "failure">,
) {
  const reset = run.failure?.usageLimitResetAt;
  if (!reset || thread.doneAt || thread.pendingRequestCount || thread.inputQueuePausedBy)
    return false;
  const resetAt = new Date(reset);
  const dispatched = await tx
    .selectFrom("runAttempts")
    .select(({ fn }) => fn.max("dispatchedAt").as("at"))
    .where("runId", "=", run.id)
    .executeTakeFirstOrThrow();
  if (resetAt <= (dispatched.at ?? run.createdAt)) return false;
  const schedule = limitRecoveryFor({ ...run, resetAt }, thread.limitRecovery);
  if (schedule) return schedule.autoResume;
  if (
    thread.parentThreadId ||
    Date.now() - resetAt.getTime() > MAX_USAGE_LIMIT_OVERDUE_ARM_MS ||
    !(await readUsageLimitRecoveryPolicy(tx)).autoResume
  )
    return false;
  await tx
    .updateTable("threads")
    .set({
      limitRecovery: jsonValue<ThreadLimitRecovery>({
        runId: run.id,
        resetAt: resetAt.toISOString(),
        autoResume: true,
        requestId: autoUsageLimitRecoveryRequestId,
      }),
    })
    .where("id", "=", thread.id)
    .execute();
  return true;
}

async function settleCancelledRecovery(
  tx: Tx,
  limited: NonNullable<Awaited<ReturnType<typeof lockLimitedThread>>>,
) {
  const { thread, run } = limited;
  if (
    !run.assignmentId ||
    !thread.limitRecovery?.autoResume ||
    thread.limitRecovery.runId !== run.id
  )
    return;
  await settleAssignmentAfterRun(tx, {
    assignmentId: run.assignmentId,
    run,
    status: "failed",
    failureSummary: run.failure?.message ?? null,
    finishedAt: run.completedAt ?? new Date(),
  });
}

/**
 * Lets a task go on after its limit reset or an account switch: its held messages are the
 * continuation, and only a task with none gets the platform's own. The caller holds
 * `usageLimitResumeKey(runId)`, then the Run, then the task.
 */
export async function resumeLimitedThread(
  tx: Tx,
  thread: ThreadRow,
  input: {
    readonly requestedBy: UserId;
    readonly runId: RunId;
    readonly switchedTo?: string;
    readonly manualKey?: string;
  },
): Promise<void> {
  await assertPersonMayContinue(tx, input.requestedBy, thread.originConnectionId, "activate");
  const now = new Date();
  await tx
    .updateTable("threads")
    .set({
      inputQueuePaused: false,
      inputQueuePausedBy: null,
      // Spent: if the continuation fails on a limit too, that one is the person's to schedule.
      limitRecovery: null,
      updatedAt: now,
    })
    .where("id", "=", thread.id)
    .execute();
  if (thread.inputQueuePaused) {
    await refreshInputQueue(tx, thread.id);
    await publishRunQueue(tx, thread.id);
  }
  const waiting = await tx
    .selectFrom("threadWorkInputs")
    .select("messageId")
    .where("threadId", "=", thread.id)
    .where("state", "=", "pending")
    .limit(1)
    .executeTakeFirst();
  if (waiting)
    await ensureQueuedRun(tx, {
      ...thread,
      inputQueuePaused: false,
      inputQueuePausedBy: null,
      limitRecovery: null,
    });
  else
    await enqueueThreadInputInTransaction(tx, {
      content: [
        {
          type: "text",
          text: input.switchedTo
            ? `Switched to ${input.switchedTo}. Continue where you left off.`
            : "Continue where you left off.",
        },
      ],
      idempotencyKey: input.manualKey ?? usageLimitResumeKey(input.runId),
      policy: "queue",
      requestedBy: input.requestedBy,
      source: {
        kind: "platform",
        cause: input.manualKey ? "manual-continuation" : usageLimitContinuationCause,
        sourceRunId: input.runId,
      },
      threadId: thread.id,
    });
  await projectThreadState(tx, thread.id, now, true);
}

/**
 * Schedules a task to go on when its usage limit resets, or cancels that. A reset that has already
 * passed resumes the task in the same commit.
 */
export async function setThreadLimitRecovery(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly authority?: ThreadCallerAuthority;
    readonly idempotencyKey: string;
    readonly requestedBy: UserId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly resetAt: string;
    readonly autoResume: boolean;
  },
): Promise<{
  readonly asOfSequence: Sequence;
  readonly resumedImmediately: boolean;
  readonly thread: Thread;
}> {
  const resetMs = Date.parse(input.resetAt);
  const resetAt = new Date(resetMs).toISOString();
  const resumeNow = input.autoResume && resetMs <= Date.now();
  const payload = {
    type: "thread.limitRecovery.set",
    threadId: input.threadId,
    runId: input.runId,
    resetAt,
    autoResume: input.autoResume,
  };
  return commitPersonalMutation(database, async (transaction, mutation) => {
    await requirePersonalOwner(transaction, input.requestedBy);
    // Every key this commit needs, in key order, before any row: the caller's check locks rows.
    const keys = resumeNow
      ? [input.idempotencyKey, usageLimitResumeKey(input.runId)].sort()
      : [input.idempotencyKey];
    for (const key of keys) await lockCommandIdempotency(transaction, input.requestedBy, key);
    await lockThreadCaller(transaction, input.authority, [input.runId]);
    const replayed = await findCommandByIdempotency(
      transaction,
      input.requestedBy,
      input.idempotencyKey,
    );
    if (replayed && !isDeepStrictEqual(replayed.payload, payload))
      throw idempotencyConflict(input.idempotencyKey);
    if (!replayed) {
      const limited = await lockLimitedThread(transaction, input);
      if (!limited)
        throw new OpensteerError({
          code: "conflict",
          message: "This task is no longer waiting on that usage limit.",
        });
      const { thread, run } = limited;
      if (input.autoResume && !resumeNow)
        await assertPersonMayContinue(
          transaction,
          input.requestedBy,
          thread.originConnectionId,
          "activate",
        );
      await assertThreadCaller(transaction, input.authority, {
        threadId: thread.id,
        activate: input.autoResume,
      });
      if (resetMs <= runDispatchedMs(run))
        throw new OpensteerError({
          code: "bad_request",
          message: "The usage-limit reset time must be after the failed Run started.",
        });
      if (!input.autoResume) await settleCancelledRecovery(transaction, limited);
      await transaction
        .insertInto("commands")
        .values({
          actorPrincipalId: await principalIdForUser(transaction, input.requestedBy),
          authoritySource: jsonValue(
            callerAuthoritySource(
              input.authority?.kind === "connection" && input.authority.approved
                ? input.authority
                : undefined,
              input.requestedBy,
            ),
          ),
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
      if (resumeNow) await resumeLimitedThread(transaction, thread, input);
      else {
        if (run.failure!.usageLimitResetAt !== resetAt) {
          await transaction
            .updateTable("runs")
            .set({ failure: jsonValue({ ...run.failure!, usageLimitResetAt: resetAt }) })
            .where("id", "=", run.id)
            .execute();
          await publishTranscriptRun(transaction, mutation, run.id);
        }
        const requestId =
          input.idempotencyKey === autoUsageLimitRecoveryRequestId
            ? "manual:auto"
            : input.idempotencyKey.slice(0, 160);
        await transaction
          .updateTable("threads")
          .set({
            limitRecovery: jsonValue<ThreadLimitRecovery>({
              runId: run.id,
              resetAt,
              autoResume: input.autoResume,
              requestId,
            }),
          })
          .where("id", "=", thread.id)
          .execute();
        await projectThreadState(transaction, thread.id, new Date(), true);
        mutation.react({ type: "usageLimitRecoveryChanged" });
      }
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
      .where("removedAt", "is", null)
      .executeTakeFirstOrThrow(
        () => new OpensteerError({ code: "not_found", message: "Task not found" }),
      );
    await assertThreadCaller(transaction, input.authority, { threadId: current.id });
    return {
      asOfSequence: await threadMutationHead(transaction, current.id),
      resumedImmediately: !replayed && resumeNow,
      thread: threadFromRow(current),
    };
  });
}

async function isOwnTask(tx: Tx, input: { readonly threadId: ThreadId }): Promise<boolean> {
  const { rows } = await sql<{
    own: boolean;
  }>`select ${wakesItself(input.threadId)} as own`.execute(tx);
  return rows[0]?.own === true;
}

/**
 * Schedules a task under the person's standing choice, or an automation's own task without it,
 * unless they already chose for this Run.
 */
export async function autoArmUsageLimitRecovery(
  database: Kysely<DatabaseSchema>,
  input: { readonly threadId: ThreadId; readonly runId: RunId; readonly resetAt: string },
): Promise<boolean> {
  return commitPersonalMutation(database, async (tx) => {
    // Re-read the standing preference under a shared lock (`personal_settings` ranks before `runs`)
    // so turning automatic recovery off serializes cleanly against an in-flight pass.
    const policy = await readUsageLimitRecoveryPolicy(tx, { lock: "share" });
    const limited = await lockLimitedThread(tx, input);
    const own = limited !== null && !limited.run.assignmentId && (await isOwnTask(tx, input));
    if (
      !limited ||
      (!policy.autoResume && !own) ||
      // Someone stopped it: it waits until the person writes or schedules it themselves.
      limited.thread.inputQueuePausedBy !== null ||
      limited.thread.limitRecovery !== null ||
      limited.thread.usageLimitResetAt?.toISOString() !== input.resetAt ||
      // When the limit ends can become known only after a Stop from a chat, which holds no queue.
      (await stoppedFromChat(tx, input.threadId, limited.run.createdAt))
    )
      return false;
    await tx
      .updateTable("threads")
      .set({
        limitRecovery: jsonValue<ThreadLimitRecovery>({
          runId: input.runId,
          resetAt: input.resetAt,
          autoResume: true,
          requestId: own ? automationUsageLimitRecoveryRequestId : autoUsageLimitRecoveryRequestId,
        }),
      })
      .where("id", "=", input.threadId)
      .execute();
    await projectThreadState(tx, input.threadId, new Date(), true);
    return true;
  });
}

/** Clears a standing-policy schedule once that preference is turned off; keeps manual choices. */
export async function autoDisarmUsageLimitRecovery(
  database: Kysely<DatabaseSchema>,
  input: { readonly threadId: ThreadId; readonly runId: RunId },
): Promise<boolean> {
  return commitPersonalMutation(database, async (tx) => {
    const limited = await lockLimitedThread(tx, input);
    const recovery = limited?.thread.limitRecovery;
    if (
      !limited ||
      !recovery?.autoResume ||
      recovery.runId !== input.runId ||
      recovery.requestId !== autoUsageLimitRecoveryRequestId
    )
      return false;
    await settleCancelledRecovery(tx, limited);
    await tx
      .updateTable("threads")
      .set({ limitRecovery: null })
      .where("id", "=", input.threadId)
      .execute();
    await projectThreadState(tx, input.threadId, new Date(), true);
    return true;
  });
}

/** Every task stopped on a usage limit whose reset is known, and the person's standing choice. */
export async function listLimitRecoveryCandidates(
  database: Kysely<DatabaseSchema>,
): Promise<LimitRecoveryCandidatesSnapshot> {
  const policy = await readUsageLimitRecoveryPolicy(database);
  const candidates = await database
    .selectFrom("threads")
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom("runs")
          .select(["runs.id", "runs.createdAt", "runs.assignmentId"])
          .whereRef("runs.threadId", "=", "threads.id")
          .orderBy("runs.runOrdinal", "desc")
          .limit(1)
          .as("latest"),
      (join) => join.onTrue(),
    )
    .select((eb) => [
      sql<boolean>`latest.assignment_id is null and ${wakesItself(eb.ref("threads.id"))}`.as(
        "wakesItself",
      ),
      "threads.id as threadId",
      "threads.createdBy as requestedBy",
      "threads.usageLimitResetAt",
      "threads.limitRecovery",
      "threads.parentThreadId",
      "latest.id as latestRunId",
      eb.fn
        .coalesce(
          eb
            .selectFrom("runAttempts")
            .select((attemptEb) => attemptEb.fn.max("dispatchedAt").as("dispatchedAt"))
            .whereRef("runAttempts.runId", "=", "latest.id"),
          "latest.createdAt",
        )
        .as("latestRunDispatchedAt"),
    ])
    .where("threads.removedAt", "is", null)
    .where("threads.doneAt", "is", null)
    .where("threads.status", "=", "failed")
    .where("threads.failureCode", "=", harnessUsageLimitFailureCode)
    .where("threads.pendingRequestCount", "=", 0)
    .where("threads.usageLimitResetAt", "is not", null)
    .$narrowType<{ usageLimitResetAt: Date }>()
    .orderBy("threads.usageLimitResetAt")
    .execute();
  return {
    policy,
    candidates,
  };
}

/** Resumes a scheduled task whose limit has reset. False when the schedule no longer stands. */
export async function admitUsageLimitResume(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly threadId: ThreadId;
    readonly requestedBy: UserId;
    readonly runId: RunId;
    readonly resetAt: string;
  },
): Promise<boolean> {
  return commitPersonalMutation(database, async (tx) => {
    if ((await readMainComputer(tx))?.restoreId) return false;
    await lockCommandIdempotency(tx, input.requestedBy, usageLimitResumeKey(input.runId));
    const policy = await readUsageLimitRecoveryPolicy(tx, { lock: "share" });
    const limited = await lockLimitedThread(tx, input);
    const recovery = limited?.thread.limitRecovery;
    if (
      !limited ||
      !recovery?.autoResume ||
      recovery.runId !== input.runId ||
      recovery.resetAt !== input.resetAt ||
      Date.parse(recovery.resetAt) > Date.now()
    )
      return false;
    // Turning automatic recovery off after the pass listed candidates must stop an auto-armed
    // resume before it starts work; manual schedules remain independent of the standing preference.
    // An automation paused meanwhile is no go-ahead for its own task any more. A Stop needs no
    // question here: it took the schedule with it.
    const automatic = recovery.requestId === autoUsageLimitRecoveryRequestId;
    const own = recovery.requestId === automationUsageLimitRecoveryRequestId;
    if ((automatic && !policy.autoResume) || (own && !(await isOwnTask(tx, input)))) {
      await settleCancelledRecovery(tx, limited);
      await tx
        .updateTable("threads")
        .set({ limitRecovery: null })
        .where("id", "=", input.threadId)
        .execute();
      await projectThreadState(tx, input.threadId, new Date(), true);
      return false;
    }
    await resumeLimitedThread(tx, limited.thread, input);
    return true;
  });
}

/**
 * How long after a failure a reading still counts its repeat as an immediate one. An older failure
 * keeps the reset the reading names, so at most one uncounted repeat fits in each such span. Well
 * under `MAX_USAGE_LIMIT_OVERDUE_ARM_MS`, so a limit ended as of its failure is still scheduled.
 */
const immediateRepeatSpanMs = 60 * 60_000;

/**
 * Gives tasks that failed without a reset time the one their account's own reading reports: the
 * last of the exhausted windows that stop the model each task uses, dated against when the Home
 * dispatched the refused Run plus the provider rollover grace (`usageLimitResumesAt`). For a recent
 * failure, a reset that has passed as the reading arrives ends the limit as of that failure, so its
 * immediate repeat counts.
 */
export async function backfillUsageLimitResetAt(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly environmentId: EnvironmentId;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly usage: HarnessObservedUsage;
  },
): Promise<readonly ThreadId[]> {
  const limited = await database
    .selectFrom("threads")
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom("runs")
          .select(["runs.id", "runs.createdAt"])
          .whereRef("runs.threadId", "=", "threads.id")
          .orderBy("runs.runOrdinal", "desc")
          .limit(1)
          .as("latest"),
      (join) => join.onTrue(),
    )
    .select((eb) => [
      "threads.id as threadId",
      "threads.modelSelection",
      "latest.id as runId",
      "latest.createdAt as runCreatedAt",
      eb
        .selectFrom("runAttempts")
        .select((attemptEb) => attemptEb.fn.max("dispatchedAt").as("dispatchedAt"))
        .whereRef("runAttempts.runId", "=", "latest.id")
        .as("dispatchedAt"),
    ])
    .where("threads.removedAt", "is", null)
    .where("threads.doneAt", "is", null)
    .where("threads.environmentId", "=", input.environmentId)
    .where("threads.harnessInstanceId", "=", input.harnessInstanceId)
    .where("threads.status", "=", "failed")
    .where("threads.failureCode", "=", harnessUsageLimitFailureCode)
    .where("threads.usageLimitResetAt", "is", null)
    .orderBy("threads.id")
    .execute();
  if (limited.length === 0) return [];
  // A window names its model by id, a task may still name it by an alias.
  const catalog = await getHarnessCatalog(database, input.environmentId, input.harnessInstanceId);
  const updated: ThreadId[] = [];
  for (const row of limited) {
    const { threadId, modelSelection, runId } = row;
    const pausedAt = runDispatchedMs({
      dispatchedAt: row.dispatchedAt,
      createdAt: row.runCreatedAt,
    });
    const resetMs = usageLimitResumesAt(
      input.usage,
      findModel(catalog?.models ?? [], modelSelection) ?? modelSelection,
      pausedAt,
    );
    if (resetMs === null) continue;
    const changed = await commitPersonalMutation(database, async (tx, mutation) => {
      const current = await lockLimitedThread(tx, { threadId, runId });
      if (
        !current ||
        current.run.failure!.usageLimitResetAt ||
        !isDeepStrictEqual(current.thread.modelSelection, modelSelection) ||
        resetMs <= runDispatchedMs(current.run)
      )
        return false;
      const now = Date.now();
      const { completedAt } = current.run;
      if (resetMs - usageResetGraceMs <= now) {
        if (!completedAt || (await immediateRepeatsSpent(tx, runId))) return false;
        if (now - completedAt.getTime() <= immediateRepeatSpanMs) {
          if (completedAt.getTime() <= runDispatchedMs(current.run)) return false;
          await endUsageLimit(tx, mutation, current, completedAt);
          return true;
        }
      }
      await recordUsageLimitReset(tx, mutation, current, new Date(resetMs).toISOString());
      return true;
    });
    if (changed) updated.push(threadId);
  }
  return updated;
}

/**
 * Ends a limit whose recorded reset is no later than the dispatch of the Run it stopped, as of when
 * the Host recorded that failure. Once its immediate repeats are spent, the reset counts as unknown.
 */
export async function repairUsageLimitReset(
  database: Kysely<DatabaseSchema>,
  input: { readonly threadId: ThreadId; readonly runId: RunId },
): Promise<boolean> {
  return commitPersonalMutation(database, async (tx, mutation) => {
    const limited = await lockLimitedThread(tx, input);
    const resetAt = limited?.thread.usageLimitResetAt;
    if (!limited || !resetAt) return false;
    const dispatchedMs = runDispatchedMs(limited.run);
    const { completedAt } = limited.run;
    if (resetAt.getTime() > dispatchedMs || !completedAt || completedAt.getTime() <= dispatchedMs)
      return false;
    if (await immediateRepeatsSpent(tx, input.runId)) {
      await recordUsageLimitReset(tx, mutation, limited, null);
      return false;
    }
    await endUsageLimit(tx, mutation, limited, completedAt);
    return true;
  });
}

/**
 * Ends the limit of every task that waits on this account, once it is signed in to again: a limit
 * belongs to the login that met it, and only a new Run can tell whether this one has room. A task
 * scheduled to go on at the reset goes on now; any other is ready for the person to resume.
 */
export async function endUsageLimitsAtSignIn(
  database: Kysely<DatabaseSchema>,
  harnessInstanceId: HarnessInstanceId,
): Promise<readonly ThreadId[]> {
  const limited = await database
    .selectFrom("threads")
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom("runs")
          .select("runs.id")
          .whereRef("runs.threadId", "=", "threads.id")
          .orderBy("runs.runOrdinal", "desc")
          .limit(1)
          .as("latest"),
      (join) => join.onTrue(),
    )
    .select(["threads.id as threadId", "latest.id as runId"])
    .where("threads.removedAt", "is", null)
    .where("threads.doneAt", "is", null)
    .where("threads.harnessInstanceId", "=", harnessInstanceId)
    .where("threads.status", "=", "failed")
    .where("threads.failureCode", "=", harnessUsageLimitFailureCode)
    .orderBy("threads.id")
    .execute();
  const ended: ThreadId[] = [];
  for (const task of limited) {
    const changed = await commitPersonalMutation(database, async (tx, mutation) => {
      const current = await lockLimitedThread(tx, task);
      if (!current) return false;
      const now = new Date();
      const resetMs = current.thread.usageLimitResetAt?.getTime();
      // Ended already. A reset no later than the Run's dispatch does not say so.
      if (resetMs && resetMs <= now.getTime() && resetMs > runDispatchedMs(current.run))
        return false;
      await endUsageLimit(tx, mutation, current, now);
      return true;
    });
    if (changed) ended.push(task.threadId);
  }
  return ended;
}
