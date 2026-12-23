import { nonTerminalRunStatuses, type AssignmentId } from "@opensteer/core";
import { sql, type RawBuilder } from "kysely";

// Aliases are table names written in code, never input.
/**
 * An outstanding delegation edge: open, or settled with its result still owed to its parent (T3
 * Code's `subagentHoldsCompletion`). Written exactly as the `delegations_outstanding_*` partial
 * indexes' predicate so the planner can use them.
 */
export function outstandingDelegation(alias = "delegations"): RawBuilder<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${a}.status = 'open' or ((${a}.status in ('completed','failed') or ${a}.result_run_id is not null) and ${a}.result_status = 'pending'))`;
}

const activeStatuses = sql.raw(nonTerminalRunStatuses.map((status) => `'${status}'`).join(","));

function completedAssignmentHasLiveResult(alias: string): RawBuilder<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${a}.status = 'completed' and exists (
    select 1 from runs result_run where result_run.id = ${a}.result_run_id
      and result_run.assignment_id = ${a}.id and result_run.status in (${activeStatuses})
  ))`;
}

export function cancelledAssignmentLineage(
  assignmentId: RawBuilder<AssignmentId>,
): RawBuilder<boolean> {
  return sql<boolean>`exists (
    with recursive ancestors(id, parent_assignment_id, status) as (
      select source.id, source.parent_assignment_id, source.status
      from delegations source where source.id = ${assignmentId}
      union
      select parent.id, parent.parent_assignment_id, parent.status
      from delegations parent join ancestors on parent.id = ancestors.parent_assignment_id
    )
    select 1 from ancestors where status = 'cancelled'
  )`;
}

/** Inputs still belong to an early-settled Assignment while its result Run can take turns. */
export function runLiveAssignment(alias = "delegations"): RawBuilder<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`((${a}.status = 'open' or ${completedAssignmentHasLiveResult(alias)})
    and not ${cancelledAssignmentLineage(sql<AssignmentId>`${a}.id`)})`;
}

/** Stop and cancellation also reach work running after its result was returned. */
export function reachableDelegation(alias = "delegations"): RawBuilder<boolean> {
  return sql<boolean>`(${outstandingDelegation(alias)} or ${completedAssignmentHasLiveResult(alias)})`;
}

/**
 * A Run that still holds its task's completion (core `runHoldsCompletion`): non-terminal, unless
 * it is in the background phase and its engine said only commands nobody awaits remain.
 */
export function runHoldsCompletion(alias = "runs"): RawBuilder<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${a}.status in (${activeStatuses}) and not (${a}.phase = 'background' and not ${a}.background_holds_completion))`;
}
