import { createHash } from "node:crypto";
import {
  OpensteerError,
  nonTerminalRunStatuses,
  runTerminationUnprovenCode,
  type EnvironmentId,
  type RunId,
  type RunnerId,
  type ThreadId,
} from "@opensteer/core";
import { sql } from "kysely";
import type { ExecutionBindingFacts } from "./execution-authority.js";
import { executionEnvironmentAdmitted } from "./resource-access.js";
import type { PersonalMutation, PersonalMutationTransaction } from "./personal-mutation.js";
import type { FinishIntent, RunnerEventReceiptTable } from "./personal-state-schema.js";
import type { RunRow } from "./schema.js";
import type { RunAttemptRow, RunnerStatementAttempt } from "./run-attempts.js";
import { storableJson } from "./storable-json.js";

interface RunnerStatement<Data = unknown> {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly runnerId: RunnerId;
  readonly runnerBootId: string;
  readonly bindingGeneration: number;
  readonly ordinal: number;
  readonly type: string;
  readonly data: Data;
  readonly emittedAt: string;
}

function orderedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderedJson);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, orderedJson(record[key])]),
  );
}

export function personalArgumentDigest(value: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(orderedJson(value)) ?? "null")
    .digest();
}

function reportedDigest(statement: RunnerStatement) {
  const { emittedAt, ...reported } = statement;
  return personalArgumentDigest(
    statement.type === "assistant.message"
      ? reported
      : { ...reported, emittedAt: new Date(emittedAt).toISOString() },
  );
}

export function runnerStatementDigest(statement: RunnerStatement) {
  return reportedDigest(storableJson(statement));
}

type Disposition = RunnerEventReceiptTable["disposition"];
type Receipt = Omit<RunnerEventReceiptTable, "committedHead">;
type Tx = PersonalMutationTransaction;
type Authority = {
  readonly kind: "current" | "superseded";
  readonly attemptId: import("@opensteer/core").RunAttemptId;
};

/** The rows a Runner statement was admitted against, read once under the Run lock. */
export interface RunnerStatementContext {
  readonly run: RunRow;
  readonly attempt: RunnerStatementAttempt;
  /** Undefined when the Run has no active session or its requester is not the owner. */
  readonly binding: ExecutionBindingFacts | undefined;
  readonly threadAdmitted: boolean;
}

/**
 * Reports of one Run written in one commit. The first is admitted against the rows it locks; the
 * rest are admitted against the same rows, which stay locked, and all receipts are written once.
 */
export interface ReportsInOneCommit {
  admitted?: RunnerStatementContext;
  readonly receipts: Receipt[];
}

function isTerminal(status: string) {
  return !nonTerminalRunStatuses.some((current) => current === status);
}

/**
 * Advances the Run's ordinal and keeps receipts only while the Run can still change. Ending a
 * Run deletes its receipts (finalizeRunOutcome owns that); the Run keeps its last statement's
 * digest so a replay to it can still be proven.
 */
export async function recordReceipts(
  tx: Tx,
  mutation: PersonalMutation,
  receipts: readonly Receipt[],
  unlessFinishing: boolean,
) {
  const [first] = receipts;
  const last = receipts.at(-1);
  if (!first || !last) return true;
  const advanced = await tx
    .updateTable("runs")
    .set({ nextRunnerOrdinal: last.ordinal + 1, lastRunnerDigest: last.reportedDigest })
    .where("id", "=", first.runId)
    .where("nextRunnerOrdinal", "=", first.ordinal)
    .$if(unlessFinishing, (query) => query.where("finishIntent", "is", null))
    .returning("status")
    .executeTakeFirst();
  if (!advanced) return false;
  if (isTerminal(advanced.status)) return true;
  mutation.receipt(async (committedHead) => {
    await tx
      .insertInto("runnerEventReceipts")
      .values(receipts.map((receipt) => ({ ...receipt, committedHead })))
      .execute();
  });
  return true;
}

/** `recordReceipts` for several Runs in one commit: true only if every one of them advanced. */
export async function recordReceiptsTogether(
  tx: Tx,
  mutation: PersonalMutation,
  runs: readonly (readonly Receipt[])[],
) {
  const said = runs.map((receipts) => ({ first: receipts[0]!, last: receipts.at(-1)! }));
  const { rows } = await sql<{ id: RunId }>`
    update runs set next_runner_ordinal = said.last + 1, last_runner_digest = said.digest
    from unnest(
      ${said.map(({ first }) => first.runId)}::text[],
      ${said.map(({ first }) => first.ordinal)}::int[],
      ${said.map(({ last }) => last.ordinal)}::int[],
      ${said.map(({ last }) => last.reportedDigest)}::bytea[]
    ) as said(run_id, first, last, digest)
    where runs.id = said.run_id and runs.next_runner_ordinal = said.first
      and runs.finish_intent is null
    returning runs.id
  `.execute(tx);
  if (rows.length !== runs.length) return false;
  mutation.receipt(async (committedHead) => {
    await tx
      .insertInto("runnerEventReceipts")
      .values(runs.flat().map((receipt) => ({ ...receipt, committedHead })))
      .execute();
  });
  return true;
}

/** Called when a Run becomes terminal; its Runner binding retires in the same commit. */
export function deleteTerminalRunReceipts(tx: Tx, mutation: PersonalMutation, runId: RunId) {
  mutation.receipt(async () => {
    await tx
      .selectFrom("runnerEventReceipts")
      .select("ordinal")
      .where("runId", "=", runId)
      .orderBy("ordinal")
      // FOR UPDATE: Deletes these rows.
      .forUpdate()
      .execute();
    await tx.deleteFrom("runnerEventReceipts").where("runId", "=", runId).execute();
  });
}

function matchFinish(intent: FinishIntent, statement: RunnerStatement, digest: Buffer) {
  const pending = intent.statement;
  if (
    !pending ||
    pending.ordinal !== statement.ordinal ||
    pending.digest !== digest.toString("hex") ||
    pending.runnerId !== statement.runnerId ||
    pending.runnerBootId !== statement.runnerBootId ||
    intent.bindingGeneration !== statement.bindingGeneration
  )
    throw new OpensteerError({
      code: "conflict",
      message: "The Run is finishing",
      retryable: true,
    });
}

/** An attempt with the session its Run is bound to, that session's Runner, and the task's place. */
function boundRows(tx: Tx) {
  return tx
    .selectFrom("runAttempts")
    .innerJoin("runs", "runs.id", "runAttempts.runId")
    .leftJoin("providerSessions as session", "session.id", "runs.providerSessionId")
    .leftJoin("runners as sessionRunner", "sessionRunner.id", "session.runnerId")
    .selectAll("runAttempts")
    .select((eb) => [
      "session.id as sessionId",
      "session.active as sessionActive",
      "session.leaseExpiresAt as sessionLeaseExpiresAt",
      "session.runnerId as sessionRunnerId",
      "session.runnerBootId as sessionRunnerBootId",
      "session.bindingGeneration as sessionBindingGeneration",
      "session.harnessInstanceId as sessionHarnessInstanceId",
      "session.status as sessionStatus",
      "sessionRunner.id as sessionRunnerRowId",
      "sessionRunner.revokedAt as sessionRunnerRevokedAt",
      eb
        .exists(
          eb
            .selectFrom("threads")
            .select(sql.lit(1).as("admitted"))
            .whereRef("threads.id", "=", "runs.threadId")
            .where(
              executionEnvironmentAdmitted(
                sql.ref("threads.environmentId"),
                sql.ref("runs.requestedBy"),
              ),
            ),
        )
        .as("threadAdmitted"),
    ]);
}
type BoundRow = RunnerStatementAttempt &
  Omit<
    NonNullable<Awaited<ReturnType<ReturnType<typeof boundRows>["executeTakeFirst"]>>>,
    keyof RunAttemptRow
  >;

/** The session a statement speaks for, where the attempt's row still carries it. */
function statedSession(candidate: BoundRow | undefined, statement: RunnerStatement) {
  return candidate?.sessionId &&
    candidate.sessionRunnerId === statement.runnerId &&
    candidate.sessionRunnerBootId === statement.runnerBootId &&
    candidate.sessionBindingGeneration === statement.bindingGeneration
    ? { active: candidate.sessionActive!, leaseExpiresAt: candidate.sessionLeaseExpiresAt }
    : undefined;
}

function statementContext(run: RunRow, bound: BoundRow): RunnerStatementContext {
  const {
    sessionId: _sessionId,
    sessionActive,
    sessionLeaseExpiresAt,
    sessionRunnerId,
    sessionRunnerBootId,
    sessionBindingGeneration,
    sessionHarnessInstanceId,
    sessionStatus,
    sessionRunnerRowId,
    sessionRunnerRevokedAt,
    threadAdmitted,
    ...attempt
  } = bound;
  return {
    run,
    attempt,
    binding:
      sessionActive && sessionRunnerRowId
        ? {
            environmentId: run.environmentId,
            finishIntent: run.finishIntent,
            runHarnessInstanceId: run.harnessInstanceId,
            requestedBy: run.requestedBy,
            runStatus: run.status,
            runBindingGeneration: run.bindingGeneration,
            threadId: run.threadId,
            bindingGeneration: sessionBindingGeneration,
            providerSessionHarnessInstanceId: sessionHarnessInstanceId!,
            leaseExpiresAt: sessionLeaseExpiresAt,
            runnerBootId: sessionRunnerBootId,
            runnerId: sessionRunnerId,
            providerSessionStatus: sessionStatus!,
            revokedAt: sessionRunnerRevokedAt,
          }
        : undefined,
    threadAdmitted: Boolean(threadAdmitted),
  };
}

/**
 * The first reports of several Runs, for one commit: their Runs are locked in order, and what they
 * are admitted against is read once for all, under those locks. Only a Run whose report is plainly
 * its next one, from the attempt at work, is answered. Any other is for its own commit to judge.
 */
export async function admitReportsTogether(
  tx: Tx,
  statements: readonly RunnerStatement[],
  nowMs: number,
): Promise<ReadonlyMap<RunId, RunnerStatementContext>> {
  const stated = new Map(statements.map((statement) => [statement.runId, statement]));
  const runs = await tx
    .selectFrom("runs")
    .selectAll()
    .where(sql<boolean>`id = any(${[...stated.keys()]}::text[])`)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const next = runs.filter((run) => {
    const statement = stated.get(run.id)!;
    return (
      run.threadId === statement.threadId &&
      run.environmentId === statement.environmentId &&
      run.bindingGeneration === statement.bindingGeneration &&
      run.nextRunnerOrdinal === statement.ordinal &&
      !run.finishIntent &&
      !isTerminal(run.status)
    );
  });
  const admitted = new Map<RunId, RunnerStatementContext>();
  if (!next.length) return admitted;
  const rows: readonly BoundRow[] = await boundRows(tx)
    .distinctOn("runAttempts.runId")
    .where(sql<boolean>`run_attempts.run_id = any(${next.map(({ id }) => id)}::text[])`)
    .whereRef("runAttempts.bindingGeneration", "=", "runs.bindingGeneration")
    .orderBy("runAttempts.runId")
    .orderBy("runAttempts.ordinal", "desc")
    .execute();
  const bound = new Map(rows.map((row) => [row.runId, row]));
  for (const run of next) {
    const statement = stated.get(run.id)!;
    const attempt = bound.get(run.id);
    const session = statedSession(attempt, statement);
    if (
      attempt &&
      attempt.runnerId === statement.runnerId &&
      attempt.runnerBootId === statement.runnerBootId &&
      attempt.status === "current" &&
      attempt.endedAt === null &&
      session?.active &&
      session.leaseExpiresAt &&
      session.leaseExpiresAt.getTime() > nowMs &&
      attempt.threadAdmitted &&
      attempt.sessionRunnerRowId &&
      attempt.sessionRunnerRevokedAt === null
    )
      admitted.set(run.id, statementContext(run, attempt));
  }
  return admitted;
}

export async function acceptPersonalRunnerStatement<Statement extends RunnerStatement>(
  tx: Tx,
  mutation: PersonalMutation,
  input: Statement,
  apply: (
    digest: Buffer,
    statement: Statement,
    authority: Authority,
    context: RunnerStatementContext,
  ) => Promise<Exclude<Disposition, "terminal-noop">>,
  options?: {
    readonly now: number;
    readonly allowExpiredLease: boolean;
    readonly verifiedContainment?: boolean | undefined;
    readonly onRunLoaded?: (run: RunnerStatementContext["run"]) => void;
    readonly together?: ReportsInOneCommit | undefined;
  },
): Promise<
  { readonly throughOrdinal: number; readonly replayed: boolean } | { readonly finishing: true }
> {
  const statement = storableJson(input);
  const together = options?.together;
  const applyWith = async (context: RunnerStatementContext, digest: Buffer, lateStop: boolean) => {
    const { run, attempt } = context;
    const receipt: Receipt = {
      runId: run.id,
      ordinal: statement.ordinal,
      runnerId: statement.runnerId,
      runnerBootId: statement.runnerBootId,
      bindingGeneration: statement.bindingGeneration,
      reportedDigest: digest,
      disposition:
        isTerminal(run.status) && !lateStop
          ? "terminal-noop"
          : await apply(
              digest,
              statement,
              { kind: attempt.status, attemptId: attempt.id },
              context,
            ),
    };
    if (together) {
      together.receipts.push(receipt);
      together.admitted = {
        ...context,
        run: { ...run, nextRunnerOrdinal: statement.ordinal + 1, lastRunnerDigest: digest },
      };
    }
    return receipt;
  };
  const admitted = together?.admitted;
  if (admitted) {
    // What this commit has recorded so far is not in the Run's row yet, so only the very next
    // report can be told apart from a repeated or a changed one. Any other is taken alone.
    if (
      isTerminal(admitted.run.status) ||
      statement.ordinal !== admitted.run.nextRunnerOrdinal ||
      statement.runId !== admitted.run.id ||
      statement.threadId !== admitted.run.threadId ||
      statement.environmentId !== admitted.run.environmentId ||
      statement.bindingGeneration !== admitted.attempt.bindingGeneration ||
      statement.runnerId !== admitted.attempt.runnerId ||
      statement.runnerBootId !== admitted.attempt.runnerBootId
    )
      throw new Error("A report recorded with others must follow the one before it");
    await applyWith(admitted, reportedDigest(statement), false);
    return { throughOrdinal: statement.ordinal, replayed: false };
  }
  const queryBoundAfterLock = (run: RunRow) =>
    boundRows(tx)
      .where("runAttempts.runId", "=", run.id)
      .where("runAttempts.bindingGeneration", "=", statement.bindingGeneration)
      .where("runAttempts.runnerId", "=", statement.runnerId)
      .where("runAttempts.runnerBootId", "=", statement.runnerBootId)
      .orderBy("runAttempts.ordinal", "desc")
      .limit(1)
      .executeTakeFirst();

  let loadedRun: RunRow | undefined;
  let receiptRunnerId: RunnerId | null = null;
  let receiptRunnerBootId: string | null = null;
  let receiptBindingGeneration: number | null = null;
  let receiptDigest: Buffer | null = null;
  let joinedBound: BoundRow | undefined;

  // Under client_sync_state, join the attempt, provider session, runner and admission facts
  // alongside the runs FOR NO KEY UPDATE lock (1 round-trip instead of 2). Only runs locks.
  const joined = await tx
    .selectFrom("runs")
    .leftJoin("runnerEventReceipts as receipt", (join) =>
      join.onRef("receipt.runId", "=", "runs.id").on("receipt.ordinal", "=", statement.ordinal),
    )
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom("runAttempts")
          .select([
            "runAttempts.connectionId as attemptConnectionId",
            "runAttempts.admittedGrantRevision as attemptAdmittedGrantRevision",
            "runAttempts.admittedAccessMode as attemptAdmittedAccessMode",
            "runAttempts.terminalEvidenceAt as attemptTerminalEvidenceAt",
            "runAttempts.contactLostAt as attemptContactLostAt",
            "runAttempts.id as attemptId",
            "runAttempts.runId as attemptRunId",
            "runAttempts.ordinal as attemptOrdinal",
            "runAttempts.reason as attemptReason",
            "runAttempts.status as attemptStatus",
            "runAttempts.startedAt as attemptStartedAt",
            "runAttempts.supersededAt as attemptSupersededAt",
            "runAttempts.supersededBy as attemptSupersededBy",
            "runAttempts.bindingGeneration as attemptBindingGeneration",
            "runAttempts.runnerId as attemptRunnerId",
            "runAttempts.runnerBootId as attemptRunnerBootId",
            "runAttempts.machineBootId as attemptMachineBootId",
            "runAttempts.modelSelection as attemptModelSelection",
            "runAttempts.dispatchedAt as attemptDispatchedAt",
            "runAttempts.engineStart as attemptEngineStart",
            "runAttempts.workingAt as attemptWorkingAt",
            "runAttempts.firstEventAt as attemptFirstEventAt",
            "runAttempts.endedAt as attemptEndedAt",
            "runAttempts.outcome as attemptOutcome",
            "runAttempts.inputTokens as attemptInputTokens",
            "runAttempts.outputTokens as attemptOutputTokens",
            "runAttempts.cachedInputTokens as attemptCachedInputTokens",
            "runAttempts.cacheWriteTokens as attemptCacheWriteTokens",
            "runAttempts.reasoningTokens as attemptReasoningTokens",
            "runAttempts.costUsd as attemptCostUsd",
          ])
          .whereRef("runAttempts.runId", "=", "runs.id")
          .where("runAttempts.bindingGeneration", "=", statement.bindingGeneration)
          .where("runAttempts.runnerId", "=", statement.runnerId)
          .where("runAttempts.runnerBootId", "=", statement.runnerBootId)
          .orderBy("runAttempts.ordinal", "desc")
          .limit(1)
          .as("attempt"),
      (join) => join.onTrue(),
    )
    .leftJoin("providerSessions as session", "session.id", "runs.providerSessionId")
    .leftJoin("runners as sessionRunner", "sessionRunner.id", "session.runnerId")
    .selectAll("runs")
    .select((eb) => [
      "receipt.runnerId as receiptRunnerId",
      "receipt.runnerBootId as receiptRunnerBootId",
      "receipt.bindingGeneration as receiptBindingGeneration",
      "receipt.reportedDigest as receiptDigest",
      "attempt.attemptConnectionId",
      "attempt.attemptAdmittedGrantRevision",
      "attempt.attemptAdmittedAccessMode",
      "attempt.attemptTerminalEvidenceAt",
      "attempt.attemptContactLostAt",
      "attempt.attemptId",
      "attempt.attemptRunId",
      "attempt.attemptOrdinal",
      "attempt.attemptReason",
      "attempt.attemptStatus",
      "attempt.attemptStartedAt",
      "attempt.attemptSupersededAt",
      "attempt.attemptSupersededBy",
      "attempt.attemptBindingGeneration",
      "attempt.attemptRunnerId",
      "attempt.attemptRunnerBootId",
      "attempt.attemptMachineBootId",
      "attempt.attemptModelSelection",
      "attempt.attemptDispatchedAt",
      "attempt.attemptEngineStart",
      "attempt.attemptWorkingAt",
      "attempt.attemptFirstEventAt",
      "attempt.attemptEndedAt",
      "attempt.attemptOutcome",
      "attempt.attemptInputTokens",
      "attempt.attemptOutputTokens",
      "attempt.attemptCachedInputTokens",
      "attempt.attemptCacheWriteTokens",
      "attempt.attemptReasoningTokens",
      "attempt.attemptCostUsd",
      "session.id as sessionId",
      "session.active as sessionActive",
      "session.leaseExpiresAt as sessionLeaseExpiresAt",
      "session.runnerId as sessionRunnerId",
      "session.runnerBootId as sessionRunnerBootId",
      "session.bindingGeneration as sessionBindingGeneration",
      "session.harnessInstanceId as sessionHarnessInstanceId",
      "session.status as sessionStatus",
      "sessionRunner.id as sessionRunnerRowId",
      "sessionRunner.revokedAt as sessionRunnerRevokedAt",
      eb
        .exists(
          eb
            .selectFrom("threads")
            .select(sql.lit(1).as("admitted"))
            .whereRef("threads.id", "=", "runs.threadId")
            .where(
              executionEnvironmentAdmitted(
                sql.ref("threads.environmentId"),
                sql.ref("runs.requestedBy"),
              ),
            ),
        )
        .as("threadAdmitted"),
    ])
    .where("runs.id", "=", statement.runId)
    .forNoKeyUpdate("runs")
    .executeTakeFirst();
  if (joined) {
    const {
      receiptRunnerId: rRunnerId,
      receiptRunnerBootId: rBootId,
      receiptBindingGeneration: rGen,
      receiptDigest: rDigest,
      attemptConnectionId,
      attemptAdmittedGrantRevision,
      attemptAdmittedAccessMode,
      attemptTerminalEvidenceAt,
      attemptContactLostAt,
      attemptId,
      attemptRunId,
      attemptOrdinal,
      attemptReason,
      attemptStatus,
      attemptStartedAt,
      attemptSupersededAt,
      attemptSupersededBy,
      attemptBindingGeneration,
      attemptRunnerId,
      attemptRunnerBootId,
      attemptMachineBootId,
      attemptModelSelection,
      attemptDispatchedAt,
      attemptEngineStart,
      attemptWorkingAt,
      attemptFirstEventAt,
      attemptEndedAt,
      attemptOutcome,
      attemptInputTokens,
      attemptOutputTokens,
      attemptCachedInputTokens,
      attemptCacheWriteTokens,
      attemptReasoningTokens,
      attemptCostUsd,
      sessionId,
      sessionActive,
      sessionLeaseExpiresAt,
      sessionRunnerId,
      sessionRunnerBootId,
      sessionBindingGeneration,
      sessionHarnessInstanceId,
      sessionStatus,
      sessionRunnerRowId,
      sessionRunnerRevokedAt,
      threadAdmitted,
      ...runRow
    } = joined;
    loadedRun = runRow;
    receiptRunnerId = rRunnerId;
    receiptRunnerBootId = rBootId;
    receiptBindingGeneration = rGen;
    receiptDigest = rDigest;
    if (attemptId !== null) {
      joinedBound = {
        connectionId: attemptConnectionId,
        admittedGrantRevision: attemptAdmittedGrantRevision,
        admittedAccessMode: attemptAdmittedAccessMode,
        terminalEvidenceAt: attemptTerminalEvidenceAt,
        contactLostAt: attemptContactLostAt,
        id: attemptId,
        runId: attemptRunId!,
        ordinal: attemptOrdinal!,
        reason: attemptReason!,
        status: attemptStatus!,
        startedAt: attemptStartedAt!,
        supersededAt: attemptSupersededAt,
        supersededBy: attemptSupersededBy,
        bindingGeneration: attemptBindingGeneration,
        runnerId: attemptRunnerId,
        runnerBootId: attemptRunnerBootId,
        machineBootId: attemptMachineBootId,
        modelSelection: attemptModelSelection,
        dispatchedAt: attemptDispatchedAt,
        engineStart: attemptEngineStart,
        workingAt: attemptWorkingAt,
        firstEventAt: attemptFirstEventAt,
        endedAt: attemptEndedAt,
        outcome: attemptOutcome,
        inputTokens: attemptInputTokens,
        outputTokens: attemptOutputTokens,
        cachedInputTokens: attemptCachedInputTokens,
        cacheWriteTokens: attemptCacheWriteTokens,
        reasoningTokens: attemptReasoningTokens,
        costUsd: attemptCostUsd,
        sessionId,
        sessionActive,
        sessionLeaseExpiresAt,
        sessionRunnerId,
        sessionRunnerBootId,
        sessionBindingGeneration,
        sessionHarnessInstanceId,
        sessionStatus,
        sessionRunnerRowId,
        sessionRunnerRevokedAt,
        threadAdmitted,
      };
    }
  }
  if (
    !loadedRun ||
    loadedRun.threadId !== statement.threadId ||
    loadedRun.environmentId !== statement.environmentId
  )
    throw new OpensteerError({
      code: "forbidden",
      message: "Runner statement does not belong to that Run",
    });
  const run = loadedRun;
  options?.onRunLoaded?.(run);
  const digest = reportedDigest(statement);
  if (receiptDigest) {
    if (
      receiptRunnerId !== statement.runnerId ||
      receiptRunnerBootId !== statement.runnerBootId ||
      receiptBindingGeneration !== statement.bindingGeneration ||
      !receiptDigest.equals(digest)
    )
      throw new OpensteerError({
        code: "conflict",
        message: "Runner ordinal was already used by another statement",
      });
    return { throughOrdinal: run.nextRunnerOrdinal - 1, replayed: true };
  }
  const terminal = isTerminal(run.status);
  // A terminal Run's receipts are gone; only its last statement's digest remains. That proves a
  // replay of the last statement (the digest covers Runner, boot and binding). Nothing proves an
  // earlier one, so it is refused; refusing an ended Run changes nothing but its Runner's copy.
  if (terminal && statement.ordinal < run.nextRunnerOrdinal) {
    if (statement.ordinal !== run.nextRunnerOrdinal - 1 || !run.lastRunnerDigest?.equals(digest))
      throw new OpensteerError({
        code: "conflict",
        message: "Runner ordinal was already used by another statement",
      });
    return { throughOrdinal: run.nextRunnerOrdinal - 1, replayed: true };
  }
  if (run.nextRunnerOrdinal !== statement.ordinal)
    throw new OpensteerError({
      code: "conflict",
      message: `Expected Runner ordinal ${run.nextRunnerOrdinal}`,
    });
  if (run.finishIntent) {
    matchFinish(run.finishIntent, statement, digest);
    return { finishing: true };
  }

  const nowMs = options?.now ?? mutation.state.now.getTime();
  const lateStopProof =
    options?.verifiedContainment !== false &&
    run.status === "failed" &&
    run.failure?.code === runTerminationUnprovenCode &&
    statement.type === "run.interrupted";

  const isBoundHealthy = (candidate: BoundRow | undefined) => {
    const sess = statedSession(candidate, statement);
    return Boolean(
      candidate &&
      (lateStopProof || sess) &&
      run.bindingGeneration === statement.bindingGeneration &&
      (terminal ||
        (sess?.active &&
          sess.leaseExpiresAt &&
          (options?.allowExpiredLease || sess.leaseExpiresAt.getTime() > nowMs) &&
          !(candidate.status === "current" && candidate.endedAt !== null))) &&
      candidate.threadAdmitted &&
      candidate.sessionRunnerRowId &&
      candidate.sessionRunnerRevokedAt === null,
    );
  };

  // The joined rows come from the statement's snapshot, taken before it waited on
  // `runs FOR NO KEY UPDATE`; only the run row is re-read after the wait. Before refusing,
  // re-read them once after the lock.
  const bound = isBoundHealthy(joinedBound) ? joinedBound : await queryBoundAfterLock(run);
  const session = statedSession(bound, statement);
  if (
    !bound ||
    (!lateStopProof && !session) ||
    run.bindingGeneration !== statement.bindingGeneration ||
    (!terminal &&
      (!session?.active ||
        !session.leaseExpiresAt ||
        (!options?.allowExpiredLease && session.leaseExpiresAt.getTime() <= nowMs) ||
        (bound.status === "current" && bound.endedAt !== null)))
  )
    throw new OpensteerError({
      code: "forbidden",
      message: "Runner statement binding is no longer current",
    });
  const context = statementContext(run, bound);

  const receipt = await applyWith(context, digest, lateStopProof);
  if (!together && !(await recordReceipts(tx, mutation, [receipt], true))) {
    const { finishIntent } = await tx
      .selectFrom("runs")
      .select("finishIntent")
      .where("id", "=", run.id)
      .executeTakeFirstOrThrow();
    if (!finishIntent) throw new Error("Runner ordinal changed before receipt");
    matchFinish(finishIntent, statement, digest);
    return { finishing: true };
  }
  return { throughOrdinal: statement.ordinal, replayed: false };
}

/** Called only after the finish owner proved that its current-child sets are empty. */
export async function recordFinishedRunnerStatement(
  tx: Tx,
  mutation: PersonalMutation,
  runId: RunId,
  intent: FinishIntent,
) {
  if (!intent.statement) return;
  const run = await tx
    .selectFrom("runs")
    .select(["status", "finishIntent"])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  const expected =
    intent.mode === "recovery" || intent.mode === "steer" ? "queued" : intent.outcome;
  const matches =
    run.status === expected || (expected === "interrupted" && run.status === "failed");
  if (
    !matches ||
    run.finishIntent?.statement?.digest !== intent.statement.digest ||
    intent.bindingGeneration === null
  )
    throw new Error("Runner finish receipt requires the frozen terminal Run");
  const { ordinal, runnerId, runnerBootId, digest } = intent.statement;
  const recorded = await recordReceipts(
    tx,
    mutation,
    [
      {
        runId,
        ordinal,
        runnerId,
        runnerBootId,
        bindingGeneration: intent.bindingGeneration,
        reportedDigest: Buffer.from(digest, "hex"),
        disposition: "applied",
      },
    ],
    false,
  );
  if (!recorded) throw new Error("Runner ordinal changed before receipt");
}
