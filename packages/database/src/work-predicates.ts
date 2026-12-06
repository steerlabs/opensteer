import { nonTerminalRunStatuses } from "@opensteer/core";
import { sql, type RawBuilder } from "kysely";

/**
 * The SQL each of task work, Assignment settlement, waits and the Stop tree walk reads the same
 * way, so they cannot drift. `alias` is a table name or alias written in code, never input.
 */

/**
 * An outstanding delegation edge: open, or settled with its result still owed to its parent (T3
 * Code's `subagentHoldsCompletion`). Written exactly as the `delegations_outstanding_*` partial
 * indexes' predicate so the planner can use them.
 */
export function outstandingDelegation(alias = "delegations"): RawBuilder<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${a}.status = 'open' or (${a}.status in ('completed','failed') and ${a}.result_status = 'pending'))`;
}

const activeStatuses = sql.raw(nonTerminalRunStatuses.map((status) => `'${status}'`).join(","));

/**
 * A Run that still holds its task's completion (core `runHoldsCompletion`): non-terminal, unless
 * it is in the background phase and its engine said only commands nobody awaits remain.
 */
export function runHoldsCompletion(alias = "runs"): RawBuilder<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${a}.status in (${activeStatuses}) and not (${a}.phase = 'background' and not ${a}.background_holds_completion))`;
}
