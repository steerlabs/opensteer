import { isDeepStrictEqual } from "node:util";
import {
  createId,
  nonTerminalRunStatuses,
  OpensteerError,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { Command } from "@opensteer/protocol/command-table";
import { sql, type Kysely } from "kysely";
import { settleAssignmentAfterRun } from "./assignment-store.js";
import { stopBackgroundWorkInTransaction } from "./background-work-store.js";
import { applyAdmittedTaskStopInterrupt, pauseThreadQueueForStop } from "./command-store.js";
import { TransactionScopeChanged } from "./connection.js";
import {
  admittedDelegationTree,
  collectDelegationTree,
  type DelegationEdge,
} from "./delegation-tree.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  admitCommand,
  admittedTaskStopThreads,
  commandNotFoundMessage,
  type AuthoritySubject,
  type ExecutionAuthority,
} from "./resource-access.js";
import type { RevokedRunGrant } from "./run-grants.js";
import { lockRunProjectionRows } from "./run-projection-locks.js";
import type { CommandRow, DatabaseSchema } from "./schema.js";
import {
  findCommandByIdempotency,
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  principalIdForUser,
  type ChannelLinks,
} from "./store-primitives.js";
import { projectThreadState, publishThreadSummary } from "./thread-status.js";

export interface TaskStopInput extends Command<"thread.stop"> {
  readonly requestedBy: UserId;
  readonly subject: AuthoritySubject;
  readonly readmit?: (database: Kysely<DatabaseSchema>) => Promise<void>;
  readonly authoritySource: Readonly<Record<string, unknown>>;
}

interface StoppedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly pending: boolean;
  readonly replacement?: true;
}

interface TaskStopLedger {
  readonly edges: readonly DelegationEdge[];
  readonly runs: readonly StoppedRun[];
}

async function admitRoot(database: Kysely<DatabaseSchema>, input: TaskStopInput) {
  const admission = await admitCommand(database, {
    ownerUserId: input.requestedBy,
    subject: input.subject,
    command: input,
  });
  const approved = input.subject.kind === "connection" && input.readmit;
  if (approved && database.isTransaction) await approved(database);
  if (admission.answer !== "now" && !(approved && admission.answer === "ask"))
    throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
  return admission.execution;
}

async function admittedTree(
  database: Kysely<DatabaseSchema>,
  input: TaskStopInput,
  execution: ExecutionAuthority | null,
  edges: readonly DelegationEdge[],
) {
  const admitted = await admittedTaskStopThreads(
    database,
    input.requestedBy,
    [...new Set([input.threadId, ...edges.map((edge) => edge.childThreadId)])],
    execution,
    !!input.readmit && input.subject.kind === "connection",
  );
  if (!admitted.has(input.threadId))
    throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
  return admittedDelegationTree(input.threadId, edges, (threadId) => admitted.has(threadId));
}

export async function taskStopScope(database: Kysely<DatabaseSchema>, input: TaskStopInput) {
  const execution = await admitRoot(database, input);
  return discoverTaskStopScope(database, input, execution);
}

async function discoverTaskStopScope(
  database: Kysely<DatabaseSchema>,
  input: TaskStopInput,
  execution: ExecutionAuthority | null,
) {
  const edges = await collectDelegationTree(database, input.threadId);
  return admittedTree(database, input, execution, edges);
}

async function scopeRuns(
  database: Kysely<DatabaseSchema>,
  threadIds: readonly ThreadId[],
  root: ThreadId,
) {
  const runs = await database
    .selectFrom("runs")
    .select(["id", "threadId", "finishIntent", "maintenance", "status", "connectionId"])
    .where("threadId", "in", threadIds)
    .where("status", "in", nonTerminalRunStatuses)
    .orderBy("runOrdinal")
    .execute();
  const own =
    runs.find(({ threadId, status }) => threadId === root && status !== "queued") ??
    runs.find(({ threadId, maintenance }) => threadId === root && maintenance === null) ??
    runs.find(({ threadId }) => threadId === root);
  return runs
    .filter((run) => run.threadId !== root || run === own)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function receipt(runs: readonly StoppedRun[], wasDuplicate: boolean) {
  const unconfirmedRunIds = runs.filter(({ replacement }) => replacement).map(({ runId }) => runId);
  return {
    interruptedRunIds: runs.map(({ runId }) => runId),
    stopRequested: runs.some(({ pending }) => pending),
    ...(unconfirmedRunIds.length ? { unconfirmedRunIds } : {}),
    wasDuplicate,
  };
}

export function stopTask(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: TaskStopInput,
  admittedThreadIds: ReadonlySet<ThreadId>,
) {
  return commitPersonalMutation(
    database,
    async (tx) => {
      await lockCommandIdempotency(tx, input.requestedBy, input.idempotencyKey);
      const execution = await admitRoot(tx, input);
      await requirePersonalOwner(tx, input.requestedBy);
      const previous = await findCommandByIdempotency(tx, input.requestedBy, input.idempotencyKey);
      if (previous) {
        if (
          previous.type !== input.type ||
          previous.threadId !== input.threadId ||
          !isDeepStrictEqual(previous.authoritySource, input.authoritySource)
        )
          throw idempotencyConflict(input.idempotencyKey);
        const ledger = previous.payload as unknown as TaskStopLedger;
        const { threadIds } = await admittedTree(tx, input, execution, ledger.edges);
        const visible = new Set(threadIds);
        return {
          ...receipt(
            ledger.runs.filter(({ threadId }) => visible.has(threadId)),
            true,
          ),
          interruptCommands: [],
          revokedGrants: [],
        };
      }

      const scope = await discoverTaskStopScope(tx, input, execution);
      if (scope.threadIds.some((id) => !admittedThreadIds.has(id))) return null;
      const runs = await scopeRuns(tx, scope.threadIds, input.threadId);
      if (input.readmit && input.subject.kind === "connection") {
        const id = input.subject.agentConnectionId;
        if (runs.some(({ connectionId }) => connectionId !== null && connectionId !== id))
          throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
      }
      const runIds = runs.map(({ id }) => id);
      const lockedRunIds = [...new Set(execution?.runId ? [...runIds, execution.runId] : runIds)];
      if (lockedRunIds.length)
        await tx
          .selectFrom("runs")
          .select("id")
          .where("id", "in", lockedRunIds)
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
      const lockedThreadIds = new Set(scope.threadIds);
      if (execution?.threadId) lockedThreadIds.add(execution.threadId);
      const threads = await tx
        .selectFrom("threads")
        .select(["id", "purpose", "inputQueuePausedBy", "limitRecovery"])
        .where("id", "in", [...lockedThreadIds])
        .where("removedAt", "is", null)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      // Handed-out work that waits for its limit to reset: this Stop calls that off, so whoever
      // handed it out hears now that it ended.
      const scheduledRunIds = threads.flatMap(({ id, limitRecovery }) =>
        limitRecovery?.autoResume && scope.threadIds.includes(id) ? [limitRecovery.runId] : [],
      );
      const calledOff = scheduledRunIds.length
        ? await tx
            .selectFrom("runs")
            .select(["id", "threadId", "assignmentId"])
            .where("id", "in", scheduledRunIds)
            .orderBy("id")
            .execute()
        : [];
      await lockRunProjectionRows(tx, {
        threadIds: scope.threadIds,
        runIds,
        assignmentIds: [
          ...scope.edges.map(({ id }) => id),
          ...calledOff.flatMap(({ assignmentId }) => assignmentId ?? []),
        ],
      });
      // Delegation creation holds its parent thread. Its effects must precede this cut or follow Stop.
      const current = await discoverTaskStopScope(tx, input, await admitRoot(tx, input));
      if (
        !isDeepStrictEqual(scope, current) ||
        !isDeepStrictEqual(runs, await scopeRuns(tx, current.threadIds, input.threadId))
      )
        throw new TransactionScopeChanged("Task changed while being stopped");

      // One Run can revoke grants before another's local finalization reaches its nodes and attempts.
      if (runIds.length) {
        await tx
          .selectFrom("executionNodes")
          .select("id")
          .where("runId", "in", runIds)
          .where("status", "=", "running")
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        await tx
          .selectFrom("runAttempts")
          .select("id")
          .where("runId", "in", runIds)
          .where("endedAt", "is", null)
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        await tx
          .selectFrom("grants")
          .select("id")
          .where("runId", "in", runIds)
          .where("status", "=", "active")
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
      }

      for (const thread of threads) {
        if (
          !scope.threadIds.includes(thread.id) ||
          thread.purpose === "voice" ||
          (thread.inputQueuePausedBy !== null && !thread.limitRecovery?.autoResume)
        )
          continue;
        await pauseThreadQueueForStop(
          tx,
          thread.id,
          input.requestedBy,
          input.authoritySource.chat !== undefined,
        );
        await projectThreadState(tx, thread.id, new Date());
        await publishThreadSummary(tx, thread.id);
      }
      for (const { id, threadId, assignmentId } of calledOff)
        if (assignmentId)
          await settleAssignmentAfterRun(tx, {
            assignmentId,
            run: { id, threadId },
            status: "interrupted",
            failureSummary: null,
            finishedAt: new Date(),
          });
      await stopBackgroundWorkInTransaction(tx, scope.threadIds);
      const id = createId("command");
      const interrupted: StoppedRun[] = [];
      const interruptCommands: CommandRow[] = [];
      const revokedGrants: RevokedRunGrant[] = [];
      for (const run of runs) {
        const intent = run.finishIntent;
        if (intent?.mode === "steer" || intent?.mode === "recovery") {
          // Finish the stopped Run in place of requeuing it. A steer has a Runner's
          // interruption statement; recovery retains the old attempt's lost-process outcome.
          await tx
            .updateTable("runs")
            .set({
              finishIntent: {
                ...intent,
                mode: intent.mode === "steer" ? "runner" : "host",
                queuedInputCancellation: "activation-input",
              },
            })
            .where("id", "=", run.id)
            .execute();
          interrupted.push({
            runId: run.id,
            threadId: run.threadId,
            pending: true,
            replacement: true,
          });
          continue;
        }
        // An ordinary terminal finish already ends the logical Run.
        if (intent) continue;
        const stopped = await applyAdmittedTaskStopInterrupt(
          tx,
          links,
          {
            type: "run.interrupt",
            threadId: run.threadId,
            runId: run.id,
            requestedBy: input.requestedBy,
            idempotencyKey: `task-stop:${id}:${run.id}`,
            keepQueueRunning: true,
          },
          input.authoritySource,
        );
        const pending = stopped.command.status === "pending";
        interrupted.push({ runId: run.id, threadId: run.threadId, pending });
        if (pending) interruptCommands.push(stopped.command);
        revokedGrants.push(...stopped.revokedGrants);
      }

      const ledger: TaskStopLedger = { edges: scope.edges, runs: interrupted };
      await tx
        .insertInto("commands")
        .values({
          id,
          actorPrincipalId: await principalIdForUser(tx, input.requestedBy),
          authoritySource: jsonValue(input.authoritySource),
          // As late as it is made: what the Stop waited for may have handed out work it reaches.
          createdAt: sql<Date>`clock_timestamp()`,
          dispatcherId: null,
          environmentId: null,
          idempotencyKey: input.idempotencyKey,
          lastError: null,
          payload: jsonValue(ledger),
          requestedBy: input.requestedBy,
          runId: null,
          status: "succeeded",
          threadId: input.threadId,
          type: input.type,
        })
        .execute();
      // The Stop also stands at every task below that it reached, so that what comes back to one
      // later needs to look nowhere else, whoever had handed out its work.
      const reached = scope.threadIds.filter((threadId) => threadId !== input.threadId);
      if (reached.length) {
        const actorPrincipalId = await principalIdForUser(tx, input.requestedBy);
        await tx
          .insertInto("commands")
          .values(
            reached.map((threadId) => ({
              id: createId("command"),
              actorPrincipalId,
              authoritySource: jsonValue({
                kind: "platform",
                cause: "task-stop",
                commandId: id,
                ...(input.authoritySource.chat === undefined ? {} : { fromChat: true }),
              }),
              createdAt: sql<Date>`clock_timestamp()`,
              dispatcherId: null,
              environmentId: null,
              idempotencyKey: `task-stop:${id}:${threadId}`,
              lastError: null,
              payload: jsonValue({ edges: [], runs: [] } satisfies TaskStopLedger),
              requestedBy: input.requestedBy,
              runId: null,
              status: "succeeded" as const,
              threadId,
              type: input.type,
            })),
          )
          .execute();
      }
      return { ...receipt(interrupted, false), interruptCommands, revokedGrants };
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}
