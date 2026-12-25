import { commitPersonalMutation } from "./personal-mutation.js";
import { publishThreadSummary } from "./thread-status.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  createId,
  nonTerminalRunStatuses,
  type EnvironmentId,
  type ExecutionSelection,
  ModelSelectionSchema,
  OpensteerError,
  type HarnessInstanceId,
  type ModelSelection,
  TriggerOccurrenceIdSchema,
  type ThreadId,
  type TriggerId,
  type TriggerOccurrenceId,
  type UserId,
} from "@opensteer/core";
import {
  MANAGED_MEMORY_WAKE_SKIPPED,
  memoryPassWakeText,
  TriggerSystemRoleSchema,
  type AutomationScript,
  type TriggerSource,
  type TriggerSystemRole,
} from "@opensteer/triggers";
import { sql, type Kysely, type Transaction } from "kysely";
import "./connection.js";
import type { DatabaseSchema, ThreadRow } from "./schema.js";
import { jsonValue, lockCommandIdempotency } from "./store-primitives.js";
import { memoryPassWakes, memoryChanges, lightSourceCheck } from "./memory-wake-window.js";

import { outstandingDelegation } from "./work-predicates.js";
import { createThreadInTransaction } from "./thread-store.js";
import { createTriggerInTransaction } from "./trigger-store.js";

/** The role row is the receipt, including paused schedules and Done workers. */

export async function createMemoryPass(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly execution: ExecutionSelection;
    readonly systemRole: TriggerSystemRole;
    readonly script: AutomationScript;
    readonly source: TriggerSource;
    readonly pauseReason: string | null;
  },
) {
  return commitPersonalMutation(database, async (transaction) => {
    await requirePersonalOwner(transaction, input.ownerId);
    const key = `memory:${input.systemRole}`;
    await sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["trigger-create", input.ownerId, key])}, 0))`.execute(
      transaction,
    );
    await lockCommandIdempotency(transaction, input.ownerId, key);
    const existing = await transaction
      .selectFrom("triggers")
      .select("id")
      .where("systemRole", "=", input.systemRole)
      .executeTakeFirst();
    if (existing) return null;
    const created = await createThreadInTransaction(transaction, {
      createdBy: input.ownerId,
      ...input.execution,
      purpose: "background-job",
      idempotencyKey: key,
      title: input.systemRole === "memory-light" ? "Memory light pass" : "Memory nightly pass",
    });
    const trigger = await createTriggerInTransaction(
      transaction,
      {
        actorThreadId: null,
        anchorThreadId: created.thread.id,
        createdBy: input.ownerId,
        idempotencyKey: key,
        name: created.thread.title,
        script: input.script,
        source: input.source,
      },
      {
        systemRole: input.systemRole,
        paused: input.pauseReason !== null,
        pauseReason: input.pauseReason,
      },
    );
    return trigger;
  });
}

/**
 * Adoption leaves ordinary tasks on their original computer. A system memory worker,
 * however, must follow Agent home. Keep its task and schedule, including Done, manual
 * pauses, wake history and the next fire time. An old Run's session must never move.
 */
export async function moveMemoryPassToHome(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly ownerId: UserId;
    readonly triggerId: TriggerId;
    readonly workerId: ThreadId;
    readonly environmentId: EnvironmentId;
    readonly choice?: Pick<ExecutionSelection, "harnessInstanceId" | "modelSelection">;
  },
) {
  return commitPersonalMutation(database, async (tx, mutation) => {
    await requirePersonalOwner(tx, input.ownerId);
    const home = await tx
      .selectFrom("personalSettings")
      .innerJoin(
        "executionEnvironments",
        "executionEnvironments.runnerId",
        "personalSettings.agentHomeComputerId",
      )
      .select("executionEnvironments.id")
      .where("personalSettings.ownerId", "=", input.ownerId)
      .where("personalSettings.agentHomeRebind", "=", false)
      .where("executionEnvironments.kind", "=", "main")
      .where("executionEnvironments.id", "=", input.environmentId)
      .forNoKeyUpdate("personalSettings")
      .executeTakeFirst();
    const unchanged = { ready: false, changed: false };
    if (!home) return unchanged;
    const choice = input.choice;
    const selected =
      choice &&
      (await tx
        .selectFrom("harnessInstances")
        .select("id")
        .where("id", "=", choice.harnessInstanceId)
        .where("enabled", "=", true)
        .where("removedAt", "is", null)
        .where("environmentId", "=", home.id)
        .forNoKeyUpdate()
        .executeTakeFirst());
    const worker = await tx
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", input.workerId)
      .where("createdBy", "=", input.ownerId)
      .where("originConnectionId", "is", null)
      .where("removedAt", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!worker) return unchanged;
    // Its `systemRole` alone says that a schedule is a memory pass. The worker of an older Home is an
    // ordinary task under another one: asking for today's kind of task stopped its memory in silence.
    const trigger = await tx
      .selectFrom("triggers")
      .select(["id", "waitingReason"])
      .where("id", "=", input.triggerId)
      .where("createdBy", "=", input.ownerId)
      .where("anchorThreadId", "=", worker.id)
      .where("kind", "=", "schedule")
      .where("systemRole", "in", ["memory-light", "memory-nightly"])
      .where("originConnectionId", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!trigger) return unchanged;
    if (worker.environmentId === home.id) return { ready: true, changed: false };
    const waiting = async (reason: string) => {
      if (trigger.waitingReason === reason) return unchanged;
      await tx
        .updateTable("triggers")
        .set({ waitingReason: reason, updatedAt: new Date() })
        .where("id", "=", trigger.id)
        .execute();
      return { ready: false, changed: true };
    };
    if (!choice || !selected)
      return waiting("Choose an AI account for a task on this Home to continue memory here.");
    // Personal mutations serialize changes to the worker, including acceptance
    // of new inputs. Never move work that still belongs to the former computer.
    if (
      worker.unconfirmedStopRunId ||
      worker.runStartHoldReason ||
      worker.pendingRequestCount ||
      worker.status === "running" ||
      worker.status === "waiting" ||
      (await hasMemoryWork(tx, worker.id, trigger.id))
    )
      return waiting(
        "Memory is waiting for work on the previous computer to finish. Reconnect that computer to continue.",
      );
    await placeMemoryPass(tx, worker, { ...choice, environmentId: home.id });
    mutation.react({ type: "triggerSchedulesChanged" });
    return { ready: true, changed: true };
  });
}

/**
 * The worker is locked. Other Personal writes cannot queue work during this read. A report is no
 * work: it waits for the next pass, which only comes once the worker is on this Home.
 */
async function hasMemoryWork(
  tx: Transaction<DatabaseSchema>,
  worker: ThreadId,
  trigger: TriggerId,
) {
  const { rows } = await sql<{ busy: boolean }>`select
    exists (select 1 from runs where thread_id = ${worker}
      and status in (${sql.join(nonTerminalRunStatuses)}))
    or exists (select 1 from thread_inputs where thread_id = ${worker} and state in ('pending', 'claimed')
      and policy <> 'report')
    or exists (select 1 from delegations where (parent_thread_id = ${worker} or child_thread_id = ${worker})
      and ${outstandingDelegation()})
    or exists (select 1 from trigger_occurrences where trigger_id = ${trigger} and status in ('pending', 'running'))
    or exists (select 1 from triggers where anchor_thread_id = ${worker} and id <> ${trigger})
    as busy`.execute(tx);
  return rows[0]?.busy !== false;
}

export interface MemoryPassExecution {
  readonly harnessInstanceId: HarnessInstanceId;
  readonly harnessRevision: number;
  readonly modelSelection: ModelSelection;
}

/**
 * Puts an admitted pass on the model the Host resolved for it, in a fresh
 * native session. No engine context carries from one pass to the next: a pass's
 * continuity is Agent home's files and its worker's own task history, which it
 * reads deliberately. The Run then freezes this choice for the pass and its
 * recovery. The caller holds the worker's Thread lock.
 */
export async function startMemoryPassInTransaction(
  transaction: Transaction<DatabaseSchema>,
  worker: ThreadRow,
  execution: MemoryPassExecution,
): Promise<{
  readonly worker: ThreadRow;
}> {
  // The input's preconditions already hold this row: harness_instances precede threads.
  const harness = await transaction
    .selectFrom("harnessInstances")
    .select(["enabled", "environmentId", "removedAt", "runtimeRevision"])
    .where("id", "=", execution.harnessInstanceId)
    .executeTakeFirst();
  if (
    !harness?.enabled ||
    harness.removedAt ||
    harness.environmentId !== worker.environmentId ||
    harness.runtimeRevision !== execution.harnessRevision
  )
    throw new OpensteerError({
      code: "conflict",
      message: MANAGED_MEMORY_WAKE_SKIPPED,
    });
  return placeMemoryPass(transaction, worker, {
    ...execution,
    environmentId: worker.environmentId,
  });
}

async function placeMemoryPass(
  transaction: Transaction<DatabaseSchema>,
  worker: ThreadRow,
  execution: ExecutionSelection,
) {
  await transaction
    .updateTable("triggers")
    .set({
      waitingReason: null,
      updatedAt: new Date(),
    })
    .where("anchorThreadId", "=", worker.id)
    .where("systemRole", "is not", null)
    .where("waitingReason", "is not", null)
    .execute();
  await transaction
    .selectFrom("providerSessions")
    .select("id")
    .where("threadId", "=", worker.id)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  await transaction
    .updateTable("providerSessions")
    .set({
      active: false,
      updatedAt: new Date(),
    })
    .where("threadId", "=", worker.id)
    .where("active", "=", true)
    .execute();
  const providerSessionId = createId("providerSession");
  await transaction
    .insertInto("providerSessions")
    .values({
      active: true,
      bindingGeneration: 0,
      continuationIdentity: null,
      harnessInstanceId: execution.harnessInstanceId,
      id: providerSessionId,
      leaseExpiresAt: null,
      leaseTokenHash: null,
      providerSessionReference: null,
      runnerBootId: null,
      runnerId: null,
      status: "starting",
      stateLayout: "session",
      threadId: worker.id,
    })
    .executeTakeFirstOrThrow();
  const updated = await transaction
    .updateTable("threads")
    .set({
      ...(execution.environmentId !== worker.environmentId && {
        environmentId: execution.environmentId,
      }),
      harnessInstanceId: execution.harnessInstanceId,
      modelSelection: jsonValue(ModelSelectionSchema.parse(execution.modelSelection)),
      updatedAt: new Date(),
    })
    .where("id", "=", worker.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  await commitPersonalMutation(transaction, async (tx, mutation) => {
    await tx
      .updateTable("threads")
      .set({ revision: mutation.sequence })
      .where("id", "=", updated.id)
      .execute();
    await publishThreadSummary(tx, updated.id);
  });
  return { worker: updated };
}
const firstPassWindow = {
  "memory-light": 24 * 60 * 60 * 1000,
  "memory-nightly": 28 * 24 * 60 * 60 * 1000,
};
/** A message can commit after a wake with an earlier timestamp; rereading one is harmless. */
const commitOverlap = 10 * 60 * 1000;
const maxConversations = 100;

/**
 * What a pass must read, as text for its wake, so positions live here and not in a model's
 * notes. It counts from the last pass that completed, so a failed pass is read again, and a first
 * pass's window starts from its first wake, so a retry reads no less. Refuses a quiet light wake
 * until connected sources, which only a model can read, are due again.
 */
export async function memoryPassWakeContext(
  transaction: Transaction<DatabaseSchema>,
  worker: ThreadRow,
  occurrenceId?: TriggerOccurrenceId,
): Promise<string> {
  const trigger = await transaction
    .selectFrom("triggers")
    .select(["id", "systemRole"])
    .where("anchorThreadId", "=", worker.id)
    .where("systemRole", "is not", null)
    .executeTakeFirstOrThrow();
  const role = TriggerSystemRoleSchema.parse(trigger.systemRole);
  const wakes = await memoryPassWakes(transaction, worker.id, trigger.id);
  const now = Date.now();
  const since = new Date(
    (wakes.completed?.getTime() ?? (wakes.first?.getTime() ?? now) - firstPassWindow[role]) -
      commitOverlap,
  );
  // A task that could not read the person's memory is never a source of it.
  const conversations = await memoryChanges(transaction, since)
    .orderBy("newest", "desc")
    .limit(maxConversations + 1)
    .execute();
  const quiet = conversations.every(
    ({ newest }) => wakes.completed && newest.getTime() <= wakes.completed.getTime(),
  );
  // T13: Manual run_now bypasses the 2-hour quiet skip so the person can run a memory pass on demand.
  const isManualOccurrence = occurrenceId
    ? (
        await transaction
          .selectFrom("triggerOccurrences")
          .select(sql<string | null>`event->'source'->>'kind'`.as("sourceKind"))
          .where("id", "=", occurrenceId)
          .executeTakeFirst()
      )?.sourceKind === "manual"
    : false;
  if (
    role === "memory-light" &&
    !isManualOccurrence &&
    quiet &&
    wakes.completed &&
    now - wakes.completed.getTime() < lightSourceCheck
  )
    throw new OpensteerError({
      code: "conflict",
      message: MANAGED_MEMORY_WAKE_SKIPPED,
    });
  return memoryPassWakeText({
    since,
    completedRunId: wakes.completed ? wakes.completedRunId : null,
    changes: conversations.slice(0, maxConversations).map((change) => ({
      id: change.threadId,
      title: change.title,
      count: Number(change.newMessages),
      first: change.firstNewAt,
      questionsAnswered: Number(change.questionsAnswered),
      questionsDismissed: Number(change.questionsDismissed),
      doneAt: change.doneSinceAt,
      doneBy: change.doneSinceBy,
    })),
    more: conversations.length > maxConversations,
  });
}

/** A pass reads its own earlier passes deliberately, so its Run starts without the worker's old wakes. */
export async function isMemoryPassWake(
  transaction: Transaction<DatabaseSchema>,
  threadId: ThreadId,
  authoritySource: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  if (authoritySource.kind !== "trigger-occurrence") return false;
  const trigger = await transaction
    .selectFrom("triggerOccurrences")
    .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
    .select("triggers.id")
    .where(
      "triggerOccurrences.id",
      "=",
      TriggerOccurrenceIdSchema.parse(authoritySource.occurrenceId),
    )
    .where("triggers.anchorThreadId", "=", threadId)
    .where("triggers.systemRole", "is not", null)
    .executeTakeFirst();
  return trigger !== undefined;
}

/**
 * Waiting is not a pause: the schedule keeps waking and each wake resolves again.
 * Admission holds this occurrence's row until its receipt commits, so a pass that
 * was accepted, or is being accepted, always wins over a retry's waiting decision.
 */
export async function recordMemoryPassWake(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly occurrenceId: TriggerOccurrenceId;
    readonly triggerId: TriggerId;
    readonly workerId: ThreadId;
    readonly waitingReason: string | null;
  },
): Promise<{
  readonly accepted: boolean;
  readonly changed: boolean;
}> {
  return commitPersonalMutation(database, async (transaction) => {
    await transaction
      .selectFrom("triggerOccurrences")
      .select("id")
      .where("id", "=", input.occurrenceId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const receipt = await transaction
      .selectFrom("threadInputs")
      .select("messageId")
      .where("threadId", "=", input.workerId)
      .where(sql<string>`authority_source->>'occurrenceId'`, "=", input.occurrenceId)
      .executeTakeFirst();
    if (receipt)
      return {
        accepted: true,
        changed: false,
      };
    const result = await transaction
      .updateTable("triggers")
      .set({
        waitingReason: input.waitingReason,
        updatedAt: new Date(),
      })
      .where("id", "=", input.triggerId)
      .where("systemRole", "is not", null)
      .where(sql<boolean>`waiting_reason is distinct from ${input.waitingReason}`)
      .executeTakeFirst();
    return {
      accepted: false,
      changed: result.numUpdatedRows > 0n,
    };
  });
}
