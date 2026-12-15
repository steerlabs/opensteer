import type { RunId } from "@opensteer/core";
import { sql, type RawBuilder, type Transaction } from "kysely";
import { wakeExecutionCommands } from "./personal-mutation.js";
import type { DatabaseSchema } from "./schema.js";

export type CommandSqlAlias = "commands" | "predecessor" | "c";

/** Whether a `run.steer` payload travels inside the Run's initial `run.execute` batch. */
export function isBatchedExecuteSteerPayload(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { readonly batchedInExecute?: unknown }).batchedInExecute === true
  );
}

/** Whether a `run.restart` payload was parked during `starting` and activates on `run.started`. */
export function isDeferredRestartPayload(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { readonly deferred?: unknown }).deferred === true
  );
}

/** SQL boolean predicate on a `commands.payload` delivery-ownership flag. */
export function sqlPayloadFlag(
  alias: CommandSqlAlias,
  flag: "batchedInExecute" | "deferred",
  expected: boolean,
): RawBuilder<boolean> {
  const ref = sql.raw(`${alias}.payload`);
  const key = sql.raw(`'${flag}'`);
  return expected
    ? sql<boolean>`coalesce((${ref}->>${key})::boolean, false) = true`
    : sql<boolean>`coalesce((${ref}->>${key})::boolean, false) = false`;
}

/** SQL predicate: a `commands` row is a `run.steer` batched into initial `run.execute`. */
export function sqlIsBatchedExecuteSteer(alias: CommandSqlAlias = "commands"): RawBuilder<boolean> {
  return sql<boolean>`(${sql.raw(`${alias}.type`)} = 'run.steer' and ${sqlPayloadFlag(alias, "batchedInExecute", true)})`;
}

/** SQL predicate: a `commands` row is a `run.restart` deferred until `run.started`. */
export function sqlIsDeferredRestart(alias: CommandSqlAlias = "commands"): RawBuilder<boolean> {
  return sql<boolean>`(${sql.raw(`${alias}.type`)} = 'run.restart' and ${sqlPayloadFlag(alias, "deferred", true)})`;
}

/** SQL predicate: a `commands` row is an active (non-deferred) `run.restart`. */
export function sqlIsActiveRestart(alias: CommandSqlAlias = "commands"): RawBuilder<boolean> {
  return sql<boolean>`(${sql.raw(`${alias}.type`)} = 'run.restart' and ${sqlPayloadFlag(alias, "deferred", false)})`;
}

/**
 * SQL predicate for dispatch listing/claiming: a `run.steer` is dispatchable
 * only while its Run is `running` and it is not batched into `run.execute`.
 */
export function sqlDispatchableRunSteer(alias: CommandSqlAlias = "commands"): RawBuilder<boolean> {
  return sql<boolean>`(${sql.raw(`${alias}.type`)} <> 'run.steer' or (runs.status = 'running' and ${sqlPayloadFlag(alias, "batchedInExecute", false)}))`;
}

/**
 * SQL predicate for dispatch listing/claiming: a `run.restart` is dispatchable
 * only once activated (not deferred).
 */
export function sqlDispatchableRunRestart(
  alias: CommandSqlAlias = "commands",
): RawBuilder<boolean> {
  return sql<boolean>`(${sql.raw(`${alias}.type`)} <> 'run.restart' or ${sqlPayloadFlag(alias, "deferred", false)})`;
}

/**
 * Wakes the Host's command dispatcher immediately when a Run enters `running`
 * with parked standalone `run.steer` commands waiting for it.
 */
export async function wakeParkedSteersIfAny(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<void> {
  const parked = await transaction
    .selectFrom("commands")
    .select("id")
    .where("runId", "=", runId)
    .where("type", "=", "run.steer")
    .where("status", "=", "pending")
    .where(sqlPayloadFlag("commands", "batchedInExecute", false))
    .limit(1)
    .executeTakeFirst();
  if (parked) await wakeExecutionCommands(transaction);
}
