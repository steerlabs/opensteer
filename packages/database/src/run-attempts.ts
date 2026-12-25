import {
  createId,
  type ModelSelection,
  type RunAttemptId,
  type RunId,
  type RunnerId,
  type HarnessInstanceId,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import type { DatabaseSchema, RunAttemptTable, RunRow } from "./schema.js";
import { sqlPayloadFlag } from "./steer-delivery.js";
import { jsonValue } from "./store-primitives.js";

export type RunAttemptRow = Selectable<RunAttemptTable>;
/**
 * The attempt a Runner statement is admitted against. The statement that locks the Run names these
 * columns, and an update's ordinary cleanup reaches it on the schema of its own migration, so it
 * leaves out the recovery and file placement fields added in 0199 and 0230.
 */
export type RunnerStatementAttempt = Omit<RunAttemptRow, "afterPlannedStop" | "agentHomePath">;
export type RunAttemptOutcome = NonNullable<RunAttemptTable["outcome"]>;

/**
 * Attempts rank with grants, last in ./lock-order.ts: every writer already
 * holds the Run, and writes them as its final locks.
 */

/**
 * The account a Run starts on. While it waits and no computer has had it, that is the one picked
 * with its message, or else whatever its task has chosen by then, even if it was claimed and went
 * back unsent. Once it is being started, its own. Reads `runs` and its `threads`.
 */
export const runAccount = sql<HarnessInstanceId>`case when runs.status = 'queued'
  and runs.maintenance is null
  and (runs.report_context is null
    or not exists (select 1 from run_attempts where run_attempts.run_id = runs.id))
  then coalesce((select seed.execution->>'harnessInstanceId' from thread_inputs seed
    where seed.message_id = runs.seed_input_id and seed.state = 'pending'), threads.harness_instance_id)
  else runs.harness_instance_id end`;

/**
 * A Run that fails at once where another waits for somebody to sign in to its account. A call and a
 * compaction can't wait. A memory pass comes again by itself, on an account that works, and would keep
 * every later one away.
 */
export const runCannotWait = sql<boolean>`(runs.voice_session_id is not null or runs.maintenance is not null
  or exists (select 1 from triggers
    join thread_inputs wake on wake.message_id = runs.seed_input_id
    where triggers.anchor_thread_id = runs.thread_id and triggers.system_role is not null
      and wake.authority_source->>'kind' = 'trigger-occurrence'))`;

/** The Run's current attempt, created as attempt 1 when it has none yet. */
export async function currentRunAttempt(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<RunAttemptRow> {
  const current = await transaction
    .selectFrom("runAttempts")
    .selectAll()
    .where("runId", "=", runId)
    .where("status", "=", "current")
    .executeTakeFirst();
  if (current) return current;
  return transaction
    .insertInto("runAttempts")
    .values({
      id: createId("runAttempt"),
      ordinal: 1,
      reason: "initial",
      runId,
      status: "current",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** Where and how the attempt was sent to a Runner; each binding replaces the last. */
export async function recordAttemptDispatch(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly attemptId: RunAttemptId;
    readonly bindingGeneration: number;
    readonly connectionId?: string | null;
    readonly machineBootId?: string | null;
    readonly modelSelection: ModelSelection;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  },
): Promise<void> {
  await transaction
    .updateTable("runAttempts")
    .set({
      bindingGeneration: input.bindingGeneration,
      ...(input.connectionId ? { connectionId: input.connectionId } : {}),
      dispatchedAt: new Date(),
      agentHomePath: sql<string | null>`(select agent_home_path from personal_settings
        where agent_home_computer_id = ${input.runnerId})`,
      machineBootId:
        input.machineBootId !== undefined
          ? input.machineBootId
          : sql<string | null>`(select machine_boot_id from runners where id = ${input.runnerId})`,
      modelSelection: jsonValue(input.modelSelection),
      runnerBootId: input.runnerBootId,
      runnerId: input.runnerId,
    })
    .where("id", "=", input.attemptId)
    .execute();
}

/**
 * Replaces the current attempt with one that will take the steered message,
 * or returns the replacement already waiting when a restart is in progress.
 */
export async function supersedeCurrentAttempt(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  reason: "steer_restart" | "recovery" = "steer_restart",
): Promise<{ readonly successor: RunAttemptRow; readonly superseded: RunAttemptRow | null }> {
  const current = await currentRunAttempt(transaction, runId);
  // The current attempt has not been sent yet: it is the replacement itself.
  if (current.reason === "steer_restart" && current.bindingGeneration === null) {
    return { successor: current, superseded: null };
  }
  const now = new Date();
  const superseded = await transaction
    .updateTable("runAttempts")
    .set({ status: "superseded", supersededAt: now })
    .where("id", "=", current.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  const successor = await transaction
    .insertInto("runAttempts")
    .values({
      id: createId("runAttempt"),
      ordinal: current.ordinal + 1,
      reason,
      runId,
      status: "current",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await transaction
    .updateTable("runAttempts")
    .set({ supersededBy: successor.id })
    .where("id", "=", superseded.id)
    .execute();
  return { successor, superseded };
}

/** The attempt that executed under `bindingGeneration`. */
export async function attemptForBinding(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  bindingGeneration: number,
): Promise<RunAttemptRow | undefined> {
  return transaction
    .selectFrom("runAttempts")
    .selectAll()
    .where("runId", "=", runId)
    .where("bindingGeneration", "=", bindingGeneration)
    .executeTakeFirst();
}

/** An unstarted steering or recovery replacement, dispatched without reclaiming the seed. */
export async function pendingReplacementAttempt(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<RunAttemptRow | undefined> {
  return database
    .selectFrom("runAttempts")
    .selectAll()
    .where("runId", "=", runId)
    .where("status", "=", "current")
    .where("reason", "in", ["steer_restart", "recovery"])
    .where("firstEventAt", "is", null)
    .executeTakeFirst();
}

export async function markAttemptStarted(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  bindingGeneration: number,
): Promise<void> {
  await transaction
    .updateTable("runAttempts")
    .set({ firstEventAt: new Date() })
    .where("runId", "=", runId)
    .where("bindingGeneration", "=", bindingGeneration)
    .where("firstEventAt", "is", null)
    .execute();
}

export async function endAttempt(
  transaction: Transaction<DatabaseSchema>,
  attemptId: RunAttemptId,
  outcome: RunAttemptOutcome,
): Promise<void> {
  await transaction
    .updateTable("runAttempts")
    .set({ endedAt: new Date(), outcome })
    .where("id", "=", attemptId)
    .where("endedAt", "is", null)
    .execute();
}

/**
 * Ends whatever of the Run's attempts is still open when the Run itself ends.
 * An attempt still executing ends with the Run's outcome, even one already
 * superseded: the Run ended before its interruption did. A replacement that
 * never reached a Runner is cancelled.
 */
export async function endOpenAttempts(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
  runOutcome: "completed" | "failed" | "interrupted",
  options?: { readonly locked?: boolean },
): Promise<void> {
  if (!options?.locked) {
    const open = await transaction
      .selectFrom("runAttempts")
      .select("id")
      .where("runId", "=", runId)
      .where("endedAt", "is", null)
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute();
    if (!open.length) return;
  }
  await transaction
    .updateTable("runAttempts")
    .set({
      endedAt: new Date(),
      outcome: sql<RunAttemptOutcome>`case when status = 'current' and dispatched_at is null then 'cancelled' else ${runOutcome} end`,
    })
    .where("runId", "=", runId)
    .where("endedAt", "is", null)
    .execute();
}

export type SteeringMode = "native" | "restart";

/** What the Runner holding or targeted by a Run last advertised for its engine. */
export type ResolvedRunHolder = NonNullable<Awaited<ReturnType<typeof runHolder>>>;

function extractAvailableHolder(holder: {
  readonly driverKind: string;
  readonly capabilities: Selectable<DatabaseSchema["runners"]>["capabilities"];
  readonly moduleDescriptors: Selectable<DatabaseSchema["runners"]>["moduleDescriptors"];
}): ResolvedRunHolder | null {
  const driver = holder.moduleDescriptors.agents?.harnessDrivers.find(
    (candidate) => candidate.driverKind === holder.driverKind,
  );
  if (!driver || driver.readiness === "unavailable") return null;
  return { capabilities: holder.capabilities, driver };
}

/**
 * Resolves a Run's Runner/driver descriptor alongside its active replacement,
 * grant, and stop state in one SQL statement so hot inbox reads and steer
 * admissions avoid 3–4 sequential round-trips.
 */
export async function resolveRunSteerFacts(
  transaction: Transaction<DatabaseSchema>,
  run: Pick<
    RunRow,
    "bindingGeneration" | "environmentId" | "harnessInstanceId" | "id" | "providerSessionId"
  >,
): Promise<{
  readonly hasActiveGrant: boolean;
  readonly holder: ResolvedRunHolder;
  readonly replacementBatchFrozen: boolean;
  readonly replacementReason: "steer_restart" | "recovery" | null;
  readonly wasStopped: boolean;
} | null> {
  const isBound = run.bindingGeneration !== null && run.providerSessionId !== null;
  const replacementBatchFrozenSql = sql<boolean>`exists(
    select 1 from commands
    where run_id = ${run.id}
      and status = 'pending'
      and (
        (type = 'run.execute' and attempts > 0)
        or (type = 'run.restart' and ${sqlPayloadFlag("commands", "deferred", true)})
      )
  )`.as("replacementBatchFrozen");
  const row = isBound
    ? await transaction
        .selectFrom("providerSessions")
        .innerJoin("runners", "runners.id", "providerSessions.runnerId")
        .innerJoin("harnessInstances", (join) =>
          join.on("harnessInstances.id", "=", run.harnessInstanceId),
        )
        .select([
          "harnessInstances.driverKind",
          "runners.capabilities",
          "runners.moduleDescriptors",
          replacementBatchFrozenSql,
          sql<"steer_restart" | "recovery" | null>`(
            select reason from run_attempts
            where run_id = ${run.id} and status = 'current'
              and reason in ('steer_restart', 'recovery')
              and first_event_at is null
            limit 1
          )`.as("replacementReason"),
          sql<boolean>`exists(
            select 1 from grants
            where run_id = ${run.id} and status = 'active'
          )`.as("hasActiveGrant"),
          sql<boolean>`exists(
            select 1 from commands
            where run_id = ${run.id} and type = 'run.interrupt'
              and (payload->'stop' is null or payload->>'expectedBindingGeneration' = ${String(run.bindingGeneration)})
          )`.as("wasStopped"),
        ])
        .where("providerSessions.id", "=", run.providerSessionId!)
        .where("providerSessions.bindingGeneration", "=", run.bindingGeneration!)
        .executeTakeFirst()
    : await transaction
        .selectFrom("executionEnvironments")
        .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
        .innerJoin("harnessInstances", (join) =>
          join.on("harnessInstances.id", "=", run.harnessInstanceId),
        )
        .select([
          "harnessInstances.driverKind",
          "runners.capabilities",
          "runners.moduleDescriptors",
          replacementBatchFrozenSql,
          sql<"steer_restart" | "recovery" | null>`(
            select reason from run_attempts
            where run_id = ${run.id} and status = 'current'
              and reason in ('steer_restart', 'recovery')
              and first_event_at is null
            limit 1
          )`.as("replacementReason"),
          sql<boolean>`false`.as("hasActiveGrant"),
          sql<boolean>`exists(
            select 1 from commands
            where run_id = ${run.id} and type = 'run.interrupt'
              and payload->'stop' is null
          )`.as("wasStopped"),
        ])
        .where("executionEnvironments.id", "=", run.environmentId)
        .where("runners.revokedAt", "is", null)
        .where("harnessInstances.environmentId", "=", run.environmentId)
        .where("harnessInstances.enabled", "=", true)
        .where("harnessInstances.removedAt", "is", null)
        .executeTakeFirst();
  if (!row) return null;
  const holder = extractAvailableHolder(row);
  if (!holder) return null;
  return {
    hasActiveGrant: row.hasActiveGrant,
    holder,
    replacementBatchFrozen: row.replacementBatchFrozen,
    replacementReason: row.replacementReason,
    wasStopped: row.wasStopped,
  };
}

/**
 * How a resolved Runner/driver pair takes a steered message: its engine's own
 * native steering, or an attempt restart with the message as the next attempt's
 * input. Null when it supports neither.
 */
export function steeringModeForHolder(holder: ResolvedRunHolder): SteeringMode | null {
  if (holder.driver.steering === true) return "native";
  return holder.capabilities.includes("attempts-v1") ? "restart" : null;
}

/**
 * What the Runner holding this Run last advertised: its capabilities and the
 * Run's engine driver. Null when no Runner holds the Run or the driver is
 * unavailable there.
 */
export async function runHolder(transaction: Transaction<DatabaseSchema>, runId: RunId) {
  const holder = await transaction
    .selectFrom("runs")
    .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
    .innerJoin("runners", "runners.id", "providerSessions.runnerId")
    .innerJoin("harnessInstances", "harnessInstances.id", "runs.harnessInstanceId")
    .select(["harnessInstances.driverKind", "runners.capabilities", "runners.moduleDescriptors"])
    .where("runs.id", "=", runId)
    .whereRef("providerSessions.bindingGeneration", "=", "runs.bindingGeneration")
    .executeTakeFirst();
  if (!holder) return null;
  const driver = holder.moduleDescriptors.agents?.harnessDrivers.find(
    (candidate) => candidate.driverKind === holder.driverKind,
  );
  if (!driver || driver.readiness === "unavailable") return null;
  return { capabilities: holder.capabilities, driver };
}

/**
 * How the Runner holding this Run takes a steered message, from its last
 * signed advertisement: its engine's own steering, or a restart with the
 * message as the next attempt's input. Null when it can take neither.
 */
export async function runSteeringMode(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<SteeringMode | null> {
  const holder = await runHolder(transaction, runId);
  if (!holder) return null;
  return steeringModeForHolder(holder);
}

export interface RunUsage {
  readonly cacheWriteTokens?: number | undefined;
  readonly cachedInputTokens?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number | undefined;
}

/**
 * Records what one attempt consumed, once, and makes the Run's usage the sum
 * over its attempts. Returns false when the attempt had already stated it.
 */
export async function recordAttemptUsage(
  transaction: Transaction<DatabaseSchema>,
  input: { readonly attemptId: RunAttemptId; readonly runId: RunId; readonly usage: RunUsage },
): Promise<boolean> {
  const recorded = await transaction
    .updateTable("runAttempts")
    .set({
      cacheWriteTokens: input.usage.cacheWriteTokens ?? null,
      cachedInputTokens: input.usage.cachedInputTokens ?? null,
      costUsd: input.usage.costUsd ?? null,
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      reasoningTokens: input.usage.reasoningTokens ?? null,
    })
    .where("id", "=", input.attemptId)
    .where("inputTokens", "is", null)
    .executeTakeFirst();
  if (recorded.numUpdatedRows !== 1n) return false;
  const total = await transaction
    .selectFrom("runAttempts")
    .select(({ fn }) => [
      fn.sum<string>("inputTokens").as("inputTokens"),
      fn.sum<string>("outputTokens").as("outputTokens"),
      fn.sum<string | null>("cachedInputTokens").as("cachedInputTokens"),
      fn.sum<string | null>("cacheWriteTokens").as("cacheWriteTokens"),
      fn.sum<string | null>("reasoningTokens").as("reasoningTokens"),
      fn.sum<string | null>("costUsd").as("costUsd"),
    ])
    .where("runId", "=", input.runId)
    .where("inputTokens", "is not", null)
    .executeTakeFirstOrThrow();
  const count = (value: string | null) => (value === null ? null : Number(value));
  await transaction
    .updateTable("runs")
    .set({
      cacheWriteTokens: count(total.cacheWriteTokens),
      cachedInputTokens: count(total.cachedInputTokens),
      costUsd: count(total.costUsd),
      inputTokens: count(total.inputTokens),
      outputTokens: count(total.outputTokens),
      reasoningTokens: count(total.reasoningTokens),
    })
    .where("id", "=", input.runId)
    .execute();
  return true;
}

/** The Run's newest hundred attempts, oldest first. */
export async function listRunAttempts(
  database: Kysely<DatabaseSchema>,
  runId: RunId,
): Promise<readonly RunAttemptRow[]> {
  const newest = await database
    .selectFrom("runAttempts")
    .selectAll()
    .where("runId", "=", runId)
    .orderBy("ordinal", "desc")
    .limit(100)
    .execute();
  return newest.reverse();
}
