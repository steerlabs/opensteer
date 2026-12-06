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
import type { Kysely } from "kysely";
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
  admitsTaskStopWorker,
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
  readonly authoritySource: Readonly<Record<string, unknown>>;
}

interface StoppedRun {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly pending: boolean;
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
  if (admission.answer !== "now")
    throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
  return admission.execution;
}

async function admittedTree(
  database: Kysely<DatabaseSchema>,
  input: TaskStopInput,
  execution: ExecutionAuthority | null,
  edges: readonly DelegationEdge[],
) {
  const threads = await database
    .selectFrom("threads")
    .select("id")
    .where("id", "in", [...new Set([input.threadId, ...edges.map((edge) => edge.childThreadId)])])
    .where("createdBy", "=", input.requestedBy)
    .where("removedAt", "is", null)
    .orderBy("id")
    .execute();
  const existing = new Set(threads.map(({ id }) => id));
  if (!existing.has(input.threadId))
    throw new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
  return admittedDelegationTree(
    input.threadId,
    edges,
    async (threadId) =>
      existing.has(threadId) &&
      (!execution || (await admitsTaskStopWorker(database, execution, { ...input, threadId }))),
  );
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
    .select(["id", "threadId", "finishIntent", "maintenance", "status"])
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
  return {
    interruptedRunIds: runs.map(({ runId }) => runId),
    stopRequested: runs.some(({ pending }) => pending),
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
    async (tx, mutation) => {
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
        .select(["id", "purpose", "inputQueuePaused"])
        .where("id", "in", [...lockedThreadIds])
        .where("removedAt", "is", null)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      await lockRunProjectionRows(tx, {
        threadIds: scope.threadIds,
        runIds,
        assignmentIds: scope.edges.map(({ id }) => id),
      });
      // Delegation creation holds its parent thread. Its effects must precede this cut or follow Stop.
      const current = await discoverTaskStopScope(tx, input, await admitRoot(tx, input));
      if (
        !isDeepStrictEqual(scope, current) ||
        !isDeepStrictEqual(runs, await scopeRuns(tx, current.threadIds, input.threadId))
      )
        throw new TransactionScopeChanged("Task changed while being stopped");

      // A replacement settles an attempt and then requeues the same logical Run.
      // Let it settle before selecting the interrupt for its new state.
      if (
        runs.some(
          ({ finishIntent }) => finishIntent?.mode === "steer" || finishIntent?.mode === "recovery",
        )
      )
        throw new TransactionScopeChanged("A task Run is changing attempts");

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
          thread.inputQueuePaused
        )
          continue;
        await pauseThreadQueueForStop(tx, thread.id, input.requestedBy);
        await projectThreadState(tx, thread.id, new Date());
        await publishThreadSummary(tx, thread.id);
      }
      const id = createId("command");
      const interrupted: StoppedRun[] = [];
      const interruptCommands: CommandRow[] = [];
      const revokedGrants: RevokedRunGrant[] = [];
      for (const run of runs) {
        // A Run with terminal evidence already settling has no further interrupt to send.
        if (run.finishIntent) continue;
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
        // Bound Runs can keep their status while their stop is pending.
        if (pending) mutation.taskWorkChanged(run.threadId);
      }

      const ledger: TaskStopLedger = { edges: scope.edges, runs: interrupted };
      await tx
        .insertInto("commands")
        .values({
          id,
          actorPrincipalId: await principalIdForUser(tx, input.requestedBy),
          authoritySource: jsonValue(input.authoritySource),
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
      return { ...receipt(interrupted, false), interruptCommands, revokedGrants };
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}
