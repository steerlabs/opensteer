import { stopBackgroundWorkInTransaction } from "./background-work-store.js";
import { commitPersonalMutation, wakeExecutionCommands } from "./personal-mutation.js";
import { refreshInputQueue } from "./waiting-inputs.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  lockLineageConnection,
  lockThreadCaller,
  assertThreadCaller,
  callerAuthoritySource,
  type ThreadCallerAuthority,
} from "./thread-caller.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  automationsPausedCause,
  automationsPausedText,
  createId,
  harnessUsageLimitFailureCode,
  nonTerminalRunStatuses,
  OpensteerError,
  taskDonePauseReason,
  taskOrderKeyAt,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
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
import { standingAutomations } from "./standing-automation.js";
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
import { enqueueThreadInputInTransaction } from "./thread-inbox.js";
import { threadIsQuiet } from "./quiet-tasks.js";
import { bindingAgentConnectionId } from "./resource-access.js";
import { collectDoneTree } from "./delegation-tree.js";
export interface ThreadWriteActor {
  readonly authority?: ThreadCallerAuthority;
  readonly requestedBy: UserId;
  readonly actorRunId?: RunId;
}

export async function requireThreadWriteAuthority(
  transaction: Transaction<DatabaseSchema>,
  thread: Pick<ThreadRow, "id" | "createdBy">,
  actor: ThreadWriteActor,
  _action: "rename" | "set_icon" | "set_group" | "set_chat" | "done" | "reopen",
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

/** What marking a task Done stops: the task, a chat's automations' own tasks, and subtasks. */
async function discoverDoneTasks(database: Kysely<DatabaseSchema>, threadId: ThreadId) {
  const tree = await collectDoneTree(database, threadId);
  const threadIds = new Set([
    threadId,
    ...tree.ownTasks,
    ...tree.assignments.map((row) => row.childThreadId),
  ]);
  return { ...tree, threadIds: [...threadIds].sort() };
}

/** The Host admits the command under all of them. */
export async function doneScopeThreadIds(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<readonly ThreadId[]> {
  return (await discoverDoneTasks(database, threadId)).threadIds;
}
async function discoverDoneScope(
  transaction: Transaction<DatabaseSchema>,
  input: SetThreadDoneInput,
) {
  const { assignments, ownTasks, threadIds } = input.done
    ? await discoverDoneTasks(transaction, input.threadId)
    : { assignments: [], ownTasks: [], threadIds: [input.threadId] };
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
    ownTasks,
    threadIds,
    runs,
    triggers,
    activeTriggerOccurrences,
    requests,
    inputs,
  };
}

/** The note one Done leaves one task. */
const pausedNoteKey = (doneKey: string, threadId: ThreadId) =>
  `automations-paused:${threadId}:${createHash("sha256").update(doneKey).digest("hex")}`;

/**
 * Tells a task, with its next turn, that Done paused its automations: nothing starts them again
 * when it is opened again. The note names all that Done holds paused there, so it replaces one the
 * task has not read yet.
 */
async function noteAutomationsPaused(
  transaction: Transaction<DatabaseSchema>,
  done: Pick<SetThreadDoneInput, "idempotencyKey" | "requestedBy">,
  threadId: ThreadId,
  automations: Parameters<typeof automationsPausedText>[0],
): Promise<void> {
  const unread = await transaction
    .updateTable("threadInputs")
    .set({ state: "cancelled", cancelReason: "withdrawn", updatedAt: new Date() })
    .where("threadId", "=", threadId)
    .where("policy", "=", "report")
    .where("state", "in", ["pending", "unknown"])
    .where(sql<boolean>`authority_source->>'cause' = ${automationsPausedCause}`)
    .returning("messageId")
    .execute();
  for (const { messageId } of unread) await refreshInputQueue(transaction, threadId, messageId);
  await enqueueThreadInputInTransaction(transaction, {
    content: [{ type: "text", text: automationsPausedText(automations) }],
    idempotencyKey: pausedNoteKey(done.idempotencyKey, threadId),
    policy: "report",
    requestedBy: done.requestedBy,
    source: { kind: "platform", cause: automationsPausedCause },
    threadId,
  }).catch((error: unknown) => {
    // A task that can take no more, because its agent's access ended say, is Done all the same.
    if (!(error instanceof OpensteerError)) throw error;
  });
}

export async function setThreadDone(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: SetThreadDoneInput,
) {
  return commitPersonalMutation(
    database,
    async (transaction, mutation) => {
      const scope = await discoverDoneScope(transaction, input);
      // Every key this commit needs, in key order, before any row. The scope is read again once all
      // is locked.
      const keys = [input.idempotencyKey];
      if (input.done && scope.triggers.length)
        keys.push(...scope.threadIds.map((id) => pausedNoteKey(input.idempotencyKey, id)));
      for (const key of keys.sort())
        await lockCommandIdempotency(transaction, input.requestedBy, key);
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
      const observed = await transaction
        .selectFrom("threads")
        .select("threads.id")
        .where("threads.id", "=", input.threadId)
        .executeTakeFirst();
      if (input.admission && !input.authority)
        await lockLineageConnection(
          transaction,
          await bindingAgentConnectionId(transaction, `run:${input.admission.runId}`),
        );
      await lockThreadCaller(
        transaction,
        input.authority,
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
      await admitThreadWrite(transaction, input);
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
      await requireThreadWriteAuthority(transaction, thread, input, input.done ? "done" : "reopen");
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
        (input.done && !input.actorRunId && (await threadIsQuiet(transaction, thread.id, now)));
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
          // Done pauses the task's automations and nothing starts them again, so an agent that ends
          // its turn this way would end its own schedule without anyone hearing of it.
          const active = await standingAutomations(transaction, input.threadId);
          if (active.length)
            throw new OpensteerError({
              code: "conflict",
              message: `This task still runs ${active.map(({ name }) => JSON.stringify(name)).join(", ")}. Done would stop that. Leave the task open, or pause or archive the automation first with opensteer_automation_control.`,
            });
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
              // An automation's own task stays open: Done, it would refuse the automation for good.
              const ends =
                row.id === thread.id ||
                scope.assignments.some(({ childThreadId }) => childThreadId === row.id);
              await transaction
                .updateTable("threads")
                .set({
                  ...(ends
                    ? {
                        doneAt: row.doneAt ?? now,
                        snoozedUntil: null,
                        doneReason: row.doneAt ? row.doneReason : input.quiet ? "quiet" : null,
                        doneBy: row.doneAt ? row.doneBy : doneBy,
                        // Done takes a task out of the list, Pinned too.
                        pinned: false,
                      }
                    : {}),
                  inputQueuePaused: false,
                  inputQueuePausedBy: null,
                  limitRecovery: null,
                })
                .where("id", "=", row.id)
                .execute();
              if (row.usageLimitResetAt !== null || row.limitRecovery !== null)
                mutation.react({ type: "usageLimitRecoveryChanged" });
            } else {
              await transaction
                .updateTable("threads")
                .set({
                  doneAt: null,
                  doneReason: null,
                  doneBy: null,
                  // A reopened task comes back at the top of its person's list.
                  ...(row.doneAt === null ? {} : { orderKey: taskOrderKeyAt(now) }),
                  updatedAt: now,
                })
                .where("id", "=", row.id)
                .execute();
              if (
                row.doneAt !== null &&
                row.status === "failed" &&
                row.failureCode === harnessUsageLimitFailureCode &&
                row.usageLimitResetAt !== null &&
                row.pendingRequestCount === 0
              )
                mutation.react({ type: "usageLimitRecoveryChanged" });
            }
          }
          if (input.done) {
            // These rows are already locked. Skip the stop write when no task left work running.
            if (threads.some((row) => row.backgroundWork?.items.length))
              await stopBackgroundWorkInTransaction(transaction, scope.threadIds);
            for (const trigger of triggers) {
              await pauseTriggerInTransaction(transaction, trigger, {
                pauseReason: taskDonePauseReason,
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
            for (const { id } of threads) {
              // A chat hears of those in tasks of their own too: it is the one to resume them.
              const own = triggers
                .filter(({ anchorThreadId }) =>
                  scope.ownTasks.includes(anchorThreadId)
                    ? id === thread.id
                    : anchorThreadId === id,
                )
                .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
              if (own.some(({ status }) => status === "active"))
                await noteAutomationsPaused(
                  transaction,
                  input,
                  id,
                  own.filter(
                    ({ status, pauseReason }) =>
                      status === "active" ||
                      (status === "paused" && pauseReason === taskDonePauseReason),
                  ),
                );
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
