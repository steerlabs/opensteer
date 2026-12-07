import { commitPersonalMutation, wakeExecutionCommands } from "./personal-mutation.js";
import { refreshInputQueue } from "./waiting-inputs.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  lockThreadCaller,
  lockLineageConnection,
  threadCallerLineageId,
  assertThreadCaller,
  callerAuthoritySource,
  type ThreadCallerAuthority,
} from "./thread-caller.js";
import { isDeepStrictEqual } from "node:util";
import {
  createId,
  nonTerminalRunStatuses,
  OpensteerError,
  type AssignmentId,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import { jsonArrayFrom } from "kysely/helpers/postgres";
import { endAgentSessionRows } from "./agent-session-store.js";
import { TransactionScopeChanged } from "./connection.js";
import type { DatabaseSchema, ThreadRow } from "./schema.js";
import {
  publishAssignmentSummaries,
  cancelAssignmentRowsInTransaction,
} from "./assignment-store.js";
import { persistRunnerControlCommand } from "./command-store.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { revokeRunGrants } from "./run-grants.js";
import { lockRunProjectionRows } from "./run-projection-locks.js";
import { cancelPending } from "./request-cancellation.js";
import { pauseTriggerInTransaction, type RunningFiringRef } from "./trigger-store.js";
import {
  idempotencyConflict,
  jsonValue,
  lockCommandIdempotency,
  principalIdForUser,
  type ChannelLinks,
} from "./store-primitives.js";
import {
  threadContinuationIdentitySelection,
  threadFromRow,
  threadPendingRequestsSelection,
  threadVisitSelection,
  threadProviderSessionSelection,
} from "./thread-row-mappers.js";
import {
  projectThreadState,
  publishRunQueue,
  publishThreadSummary,
  threadMutationHead,
} from "./thread-status.js";
import { admitRunToolCallInTransaction, type RunToolAdmissionInput } from "./run-tool-admission.js";
import { threadIsQuiet } from "./quiet-tasks.js";
import { bindingAgentConnectionId } from "./resource-access.js";
export interface ThreadWriteActor {
  readonly authority?: ThreadCallerAuthority;
  readonly requestedBy: UserId;
  readonly actorRunId?: RunId;
}

export async function requireThreadWriteAuthority(
  transaction: Transaction<DatabaseSchema>,
  thread: Pick<ThreadRow, "id" | "createdBy">,
  actor: ThreadWriteActor,
  _action: "rename" | "set_icon" | "done" | "reopen",
): Promise<void> {
  await requirePersonalOwner(transaction, actor.requestedBy);
  await assertThreadCaller(transaction, actor.authority, {
    threadId: thread.id,
  });
  if (actor.actorRunId) {
    const run = await transaction
      .selectFrom("runs")
      .select(["requestedBy", "status"])
      .where("id", "=", actor.actorRunId)
      .executeTakeFirst();
    if (
      !run ||
      run.requestedBy !== actor.requestedBy ||
      !nonTerminalRunStatuses.some((status) => status === run.status)
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "Writing Run is no longer active",
      });
  }
}
export interface SetThreadDoneInput extends ThreadWriteActor {
  readonly done: boolean;
  readonly idempotencyKey: string;
  readonly threadId: ThreadId;
  readonly admission?: RunToolAdmissionInput;
  /**
   * The Host moving a quiet task to Done for its creator: it happens only if
   * the task is still quiet once every lock is held, and otherwise changes and
   * records nothing, so a later pass may try again.
   */
  readonly quiet?: true;
}

/** The open Assignments a task serves or handed out, and every open one beneath them. */
async function openDoneAssignments(database: Kysely<DatabaseSchema>, threadId: ThreadId) {
  return (
    await sql<{
      id: AssignmentId;
      childThreadId: ThreadId;
      parentThreadId: ThreadId;
    }>`
    with recursive tree as (
      select id, child_thread_id, parent_thread_id from delegations
      where status = 'open' and (child_thread_id = ${threadId} or parent_thread_id = ${threadId})
      union
      select child.id, child.child_thread_id, child.parent_thread_id from delegations child
      join tree parent on child.parent_assignment_id = parent.id where child.status = 'open'
    ) select * from tree order by id
  `.execute(database)
  ).rows;
}

/**
 * The Threads marking a task Done stops: the task and the subtask Threads its
 * open Assignments reach. The Host admits the command under all of them.
 */
export async function doneScopeThreadIds(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<readonly ThreadId[]> {
  const assignments = await openDoneAssignments(database, threadId);
  return [...new Set([threadId, ...assignments.map((row) => row.childThreadId)])].sort();
}
async function discoverDoneScope(
  transaction: Transaction<DatabaseSchema>,
  input: SetThreadDoneInput,
) {
  const assignments = input.done ? await openDoneAssignments(transaction, input.threadId) : [];
  const threadIds = [
    ...new Set([input.threadId, ...assignments.map((row) => row.childThreadId)]),
  ].sort();
  const runs = await transaction
    .selectFrom("runs")
    .select(["id", "threadId"])
    .where((eb) =>
      eb.or([
        eb.and([
          eb("threadId", "in", threadIds),
          eb.or([
            eb("status", "in", nonTerminalRunStatuses),
            eb(
              "id",
              "in",
              eb
                .selectFrom("requests")
                .select("originatingRunId")
                .where("originatingThreadId", "in", threadIds)
                .where("status", "=", "pending"),
            ),
          ]),
        ]),
        ...(input.actorRunId ? [eb("id", "=", input.actorRunId)] : []),
      ]),
    )
    .orderBy("id")
    .execute();
  const triggers = await transaction
    .selectFrom("triggers")
    .select("id")
    .where("anchorThreadId", "in", threadIds)
    .orderBy("id")
    .execute();
  const activeTriggerOccurrences = triggers.length
    ? await transaction
        .selectFrom("triggerOccurrences")
        .select("id")
        .where(
          "triggerId",
          "in",
          triggers.map(({ id }) => id),
        )
        .where("status", "in", ["pending", "running"])
        .orderBy("id")
        .execute()
    : [];
  const requests = await transaction
    .selectFrom("requests")
    .select(["id"])
    .where("originatingThreadId", "in", threadIds)
    .where("status", "=", "pending")
    .orderBy("id")
    .execute();
  const inputs = await transaction
    .selectFrom("threadInputs")
    .select("messageId")
    .where("threadId", "in", threadIds)
    .where("state", "in", ["pending", "claimed"])
    .where("policy", "<>", "report")
    .orderBy("messageId")
    .execute();
  return {
    assignments,
    threadIds,
    runs,
    triggers,
    activeTriggerOccurrences,
    requests,
    inputs,
  };
}
export async function setThreadDone(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: SetThreadDoneInput,
) {
  return commitPersonalMutation(
    database,
    async (transaction, mutation) => {
      await lockCommandIdempotency(transaction, input.requestedBy, input.idempotencyKey);
      const payload = {
        threadId: input.threadId,
        done: input.done,
        ...(input.actorRunId
          ? {
              actorRunId: input.actorRunId,
            }
          : {}),
        ...(input.quiet
          ? {
              quiet: true,
            }
          : {}),
      };
      const existing = await transaction
        .selectFrom("commands")
        .selectAll()
        .where("requestedBy", "=", input.requestedBy)
        .where("idempotencyKey", "=", input.idempotencyKey)
        .executeTakeFirst();
      if (
        existing &&
        (existing.type !== "thread.done.set" || !isDeepStrictEqual(existing.payload, payload))
      )
        throw idempotencyConflict(input.idempotencyKey);
      const scope = await discoverDoneScope(transaction, input);
      const selfDone =
        input.actorRunId &&
        scope.runs.some((run) => run.id === input.actorRunId && run.threadId === input.threadId);
      const observed = await transaction
        .selectFrom("threads")
        .select("threads.id")
        .$if(!existing && input.done && !selfDone, (query) =>
          query.select((eb) =>
            jsonArrayFrom(
              eb
                .selectFrom("agentSessions")
                .select("agentSessions.id")
                .where("agentSessions.threadId", "in", scope.threadIds)
                .where("agentSessions.userId", "=", input.requestedBy)
                .where("agentSessions.status", "=", "active")
                .$if(scope.threadIds.length === 1, (sessions) =>
                  sessions.where("threads.worker", "=", "external"),
                )
                .orderBy("agentSessions.id"),
            ).as("activeSessions"),
          ),
        )
        .where("threads.id", "=", input.threadId)
        .executeTakeFirst();
      const sessions = observed?.activeSessions;
      const checkedQuietAt = sessions?.length && input.quiet ? new Date() : undefined;
      const quietWithSessions = checkedQuietAt
        ? !input.actorRunId && (await threadIsQuiet(transaction, input.threadId, checkedQuietAt))
        : undefined;
      if (input.admission && !input.authority)
        await lockLineageConnection(
          transaction,
          await bindingAgentConnectionId(transaction, `run:${input.admission.runId}`),
        );
      // Whoever acts below. A caller this Done's own effect would unseat is admitted first.
      let actor: SetThreadDoneInput = input;
      if (sessions?.length && quietWithSessions !== false) {
        if (input.authority) {
          await lockLineageConnection(
            transaction,
            await threadCallerLineageId(transaction, input.authority),
          );
          // Admission before effect: the door admits the caller again here, while the session
          // it may be acting in is still live, and the checks below read it as admitted. Done
          // ends that session; admitted after, the caller would refuse its own act.
          const { admit, ...admitted } = input.authority;
          if (admit) {
            await admit(transaction);
            actor = { ...input, authority: admitted };
          }
        }
        const ended = await endAgentSessionRows(
          transaction,
          sessions.map(({ id }) => id),
          "done",
        );
        mutation.sessionsEndedByDone(ended.map(({ id }) => id));
      }
      await lockThreadCaller(
        transaction,
        actor.authority,
        scope.runs.map((run) => run.id),
      );
      const lockedRunIds = [
        ...new Set([
          ...scope.runs.map(({ id }) => id),
          ...(input.admission && !input.authority ? [input.admission.runId] : []),
        ]),
      ].sort();
      const lockedRuns = lockedRunIds.length
        ? await transaction
            .selectFrom("runs")
            .selectAll()
            .where("id", "in", lockedRunIds)
            .orderBy("id")
            .forNoKeyUpdate()
            .execute()
        : [];
      const scopeRunIds = new Set(scope.runs.map(({ id }) => id));
      const runs = lockedRuns.filter((run) => scopeRunIds.has(run.id));
      const activeTriggerOccurrences = scope.activeTriggerOccurrences.length
        ? await transaction
            .selectFrom("triggerOccurrences")
            .select([
              "commandId",
              "environmentId",
              "executionGeneration",
              "id",
              "runnerBootId",
              "runnerId",
              "status",
            ])
            .where(
              "id",
              "in",
              scope.activeTriggerOccurrences.map(({ id }) => id),
            )
            .orderBy("id")
            .forNoKeyUpdate()
            .execute()
        : [];
      await admitThreadWrite(transaction, actor);
      if (!observed)
        throw new OpensteerError({
          code: "not_found",
          message: "Task not found",
        });
      const threads = await transaction
        .selectFrom("threads")
        .selectAll()
        .where("id", "in", scope.threadIds)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      const thread = threads.find(({ id }) => id === input.threadId)!;
      await requireThreadWriteAuthority(transaction, thread, actor, input.done ? "done" : "reopen");
      const triggers = scope.triggers.length
        ? await transaction
            .selectFrom("triggers")
            .selectAll()
            .where(
              "id",
              "in",
              scope.triggers.map(({ id }) => id),
            )
            .orderBy("id")
            .forNoKeyUpdate()
            .execute()
        : [];
      if (triggers.length)
        await transaction
          .selectFrom("triggerWatchActivations")
          .select("id")
          .where(
            "triggerId",
            "in",
            triggers.map(({ id }) => id),
          )
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
      await lockRunProjectionRows(transaction, {
        runIds: runs.map(({ id }) => id),
        threadIds: scope.threadIds,
        assignmentIds: scope.assignments.map(({ id }) => id),
        requestIds: scope.requests.map(({ id }) => id),
      });
      if (!isDeepStrictEqual(scope, await discoverDoneScope(transaction, input)))
        throw new TransactionScopeChanged("Task changed while being marked Done");

      const interruptCommands = [];
      const runningTriggerFirings: RunningFiringRef[] = [];
      let doneWhenRunEnds = false;
      const now = new Date();
      const stillQuiet =
        !input.quiet ||
        (input.done &&
          !input.actorRunId &&
          (await threadIsQuiet(transaction, thread.id, checkedQuietAt ?? now)));
      if (quietWithSessions !== undefined && quietWithSessions !== stillQuiet)
        throw new TransactionScopeChanged("Task changed while being marked Done");
      const authoritySource = jsonValue(
        input.quiet
          ? {
              kind: "quiet-tasks",
              userId: input.requestedBy,
            }
          : callerAuthoritySource(input.authority, input.requestedBy),
      );
      if (!existing && stillQuiet) {
        const self =
          input.done &&
          runs.find((run) => run.id === input.actorRunId && run.threadId === input.threadId);
        if (self) {
          await transaction
            .updateTable("runs")
            .set({
              doneWhenFinished: true,
            })
            .where("id", "=", self.id)
            .execute();
          doneWhenRunEnds = true;
        } else {
          // Both direct Done and reopen withdraw pending deferred self-Done on the affected
          // tasks (the calling Run, locked above only to authorize it, keeps its intent when
          // acting on another task).
          const affectedRuns = input.done
            ? runs.filter(({ threadId }) => scope.threadIds.includes(threadId))
            : runs.filter(({ threadId }) => threadId === input.threadId);
          if (affectedRuns.length)
            await transaction
              .updateTable("runs")
              .set({
                doneWhenFinished: false,
              })
              .where(
                "id",
                "in",
                affectedRuns.map(({ id }) => id),
              )
              .execute();
          const doneBy = input.quiet
            ? ("quiet" as const)
            : input.authority || input.actorRunId || input.admission
              ? ("agent" as const)
              : ("person" as const);
          for (const row of threads) {
            if (input.done) {
              await transaction
                .updateTable("threads")
                .set({
                  doneAt: row.doneAt ?? now,
                  doneReason: row.doneAt ? row.doneReason : input.quiet ? "quiet" : null,
                  doneBy: row.doneAt ? row.doneBy : doneBy,
                  inputQueuePaused: false,
                  inputQueuePausedBy: null,
                })
                .where("id", "=", row.id)
                .execute();
            } else
              await transaction
                .updateTable("threads")
                .set({
                  doneAt: null,
                  doneReason: null,
                  doneBy: null,
                  updatedAt: now,
                })
                .where("id", "=", row.id)
                .execute();
          }
          if (input.done) {
            for (const trigger of triggers) {
              await pauseTriggerInTransaction(transaction, trigger, {
                pauseReason: "Paused because its task was marked done.",
                pausedBy: "system",
              });
            }
            for (const row of threads) {
              if (!row.inputQueuePaused) continue;
              await refreshInputQueue(transaction, row.id);
              await publishRunQueue(transaction, row.id);
            }
            const cancelledAssignments = await cancelAssignmentRowsInTransaction(
              transaction,
              scope.assignments.map(({ id }) => id),
              now,
            );
            const cancelledInputs = await transaction
              .updateTable("threadInputs")
              .set({
                state: "cancelled",
                cancelReason: "task-done",
                updatedAt: now,
              })
              .where("threadId", "in", scope.threadIds)
              .where("state", "in", ["pending", "claimed"])
              .where("policy", "<>", "report")
              .returningAll()
              .execute();
            for (const row of cancelledInputs) {
              const owner = threads.find(({ id }) => id === row.threadId)!;
              await refreshInputQueue(transaction, owner.id, row.messageId);
            }
            await cancelPending(transaction, {
              reason: "thread-archived",
              resolvedAt: now,
              requestIds: scope.requests.map(({ id }) => id),
            });
            for (const assignment of cancelledAssignments)
              await publishAssignmentSummaries(transaction, assignment, true);
            const pendingTriggerOccurrences = activeTriggerOccurrences.filter(
              (row) => row.status === "pending",
            );
            for (const row of activeTriggerOccurrences) {
              if (row.status === "running" && row.runnerId && row.runnerBootId) {
                runningTriggerFirings.push({
                  commandId: row.commandId,
                  environmentId: row.environmentId,
                  executionGeneration: row.executionGeneration,
                  occurrenceId: row.id,
                  runnerBootId: row.runnerBootId,
                  runnerId: row.runnerId,
                });
              }
            }
            if (pendingTriggerOccurrences.length) {
              await transaction
                .selectFrom("commands")
                .select("id")
                .where(
                  "id",
                  "in",
                  pendingTriggerOccurrences.map(({ commandId }) => commandId),
                )
                .orderBy("id", "asc")
                .forNoKeyUpdate()
                .execute();
              const cancellation = {
                code: "canceled_by_task_done",
                message: "Automation occurrence was canceled because its task was marked done",
              };
              for (const row of pendingTriggerOccurrences) {
                const command = await transaction
                  .updateTable("commands")
                  .set({
                    lastError: jsonValue(cancellation),
                    status: "failed",
                    updatedAt: now,
                  })
                  .where("id", "=", row.commandId)
                  .where("status", "=", "pending")
                  .executeTakeFirst();
                if (command.numUpdatedRows !== 1n) continue;
                await transaction
                  .updateTable("triggerOccurrences")
                  .set({
                    completedAt: now,
                    error: jsonValue(cancellation),
                    status: "canceled",
                    updatedAt: now,
                  })
                  .where("id", "=", row.id)
                  .where("status", "=", "pending")
                  .execute();
              }
              await wakeExecutionCommands(transaction);
            }
            for (const run of runs) {
              if (
                !scope.threadIds.includes(run.threadId) ||
                !nonTerminalRunStatuses.some((status) => status === run.status)
              )
                continue;
              if (
                run.status === "queued" ||
                (run.status === "starting" && run.bindingGeneration === null)
              ) {
                await finalizeRunTransaction(transaction, {
                  completedAt: now,
                  links,
                  runId: run.id,
                  source: "host",
                  status: "interrupted",
                  queuedInputCancellation: "activation-input",
                  requestCancellationReason: "thread-archived",
                });
              } else {
                interruptCommands.push(
                  await persistRunnerControlCommand(transaction, {
                    id: createId("command"),
                    actorPrincipalId: await principalIdForUser(transaction, input.requestedBy),
                    authoritySource,
                    dispatcherId: null,
                    environmentId: run.environmentId,
                    idempotencyKey: `task-done:${input.idempotencyKey}:${run.id}`,
                    lastError: null,
                    payload: jsonValue({
                      type: "run.interrupt",
                      runId: run.id,
                      threadId: run.threadId,
                    }),
                    requestedBy: input.requestedBy,
                    runId: run.id,
                    status: "pending",
                    threadId: run.threadId,
                    type: "run.interrupt",
                  }),
                );
              }
            }
          }
          for (const row of threads) {
            await projectThreadState(transaction, row.id, now);
            await publishThreadSummary(transaction, row.id);
          }
        }
        await transaction
          .insertInto("commands")
          .values({
            id: createId("command"),
            actorPrincipalId: await principalIdForUser(transaction, input.requestedBy),
            authoritySource,
            dispatcherId: null,
            environmentId: thread.environmentId,
            idempotencyKey: input.idempotencyKey,
            lastError: null,
            payload: jsonValue(payload),
            requestedBy: input.requestedBy,
            runId: input.actorRunId ?? null,
            status: "succeeded",
            threadId: thread.id,
            type: "thread.done.set",
          })
          .execute();
      } else
        doneWhenRunEnds = runs.some((run) => run.id === input.actorRunId && run.doneWhenFinished);
      const revokedGrants =
        !existing && stillQuiet && input.done && !doneWhenRunEnds
          ? await revokeRunGrants(
              transaction,
              runs.filter((run) => scope.threadIds.includes(run.threadId)).map(({ id }) => id),
              "stopped",
            )
          : [];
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
        asOfSequence: await threadMutationHead(transaction, thread.id),
        thread: threadFromRow(current),
        interruptCommands,
        revokedGrants,
        runningTriggerFirings,
        wasDuplicate: !!existing,
        doneWhenRunEnds,
      };
    },
    (error) => error instanceof TransactionScopeChanged,
  );
}
export async function admitThreadWrite(
  transaction: Transaction<DatabaseSchema>,
  input: ThreadWriteActor & {
    readonly threadId: ThreadId;
    readonly admission?: RunToolAdmissionInput;
  },
): Promise<void> {
  await assertThreadCaller(transaction, input.authority, {
    threadId: input.threadId,
  });
  if (!input.admission) return;
  if (
    input.admission.runId !== input.actorRunId ||
    input.admission.action !== "thread.write" ||
    input.admission.requestedBy !== input.requestedBy
  ) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Thread write admission disagrees with Run",
    });
  }
  await admitRunToolCallInTransaction(transaction, input.admission);
}
