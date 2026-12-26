import { nonTerminalRunStatuses, type AssignmentId, type ThreadId } from "@opensteer/core";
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
 * The delegations a change in these tasks can end: their own and every one above. A commit that may end
 * them locks them at their rank (`lockThreadProjectionParents`), long before it asks at its close.
 */
export function assignmentsAbove(threadIds: readonly ThreadId[]): RawBuilder<AssignmentId> {
  return sql<AssignmentId>`(
    with recursive above(id, parent_assignment_id) as (
      select id, parent_assignment_id from delegations
      where child_thread_id = any(${[...threadIds]}::text[])
      union
      select parent.id, parent.parent_assignment_id
      from delegations parent join above on parent.id = above.parent_assignment_id
    )
    select id from above
  )`;
}

/**
 * Whether anything of a delegation is still alive or owed, which is all its end waits for: a question
 * or an answer on its way, an input, a child's result, and, for itself and every task below it, a Run
 * at work or the proof that one has stopped. A report starts no work, so it holds nothing open. What
 * was cancelled below holds it until it has really ended, down to a command nobody awaits. A computer
 * that was removed can prove nothing any more, so nothing waits for it.
 */
export function assignmentOwesWork(alias: string): RawBuilder<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(
    exists (select 1 from requests join runs asker on asker.id = requests.originating_run_id
      left join request_continuations answer on answer.request_id = requests.id
      where asker.assignment_id = ${a}.id and (requests.status = 'pending' or ${answerOwed("answer")}))
    or exists (select 1 from thread_inputs held where held.assignment_id = ${a}.id
      and held.thread_id = ${a}.child_thread_id and held.state in ('pending', 'claimed') and held.policy <> 'report')
    or exists (select 1 from delegations child where child.parent_assignment_id = ${a}.id
      and ${outstandingDelegation("child")})
    or exists (
      with recursive tree(id, cancelled) as (
        select ${a}.id, false
        union
        select below.id, tree.cancelled or below.status = 'cancelled'
        from delegations below join tree on below.parent_assignment_id = tree.id
      )
      select 1 from tree
      join runs work on work.assignment_id = tree.id
      join threads worker on worker.id = work.thread_id
      where ${runHoldsCompletion("work")}
        or (tree.cancelled and work.status in (${activeStatuses}))
        or (worker.unconfirmed_stop_run_id = work.id and exists (
          select 1 from execution_environments
          join runners on runners.id = execution_environments.runner_id
          where execution_environments.id = work.environment_id and runners.revoked_at is null))
    )
  )`;
}

/**
 * A Run that still holds its task's completion (core `runHoldsCompletion`): non-terminal, unless
 * it is in the background phase and its engine said only commands nobody awaits remain.
 */
export function runHoldsCompletion(alias = "runs"): RawBuilder<boolean> {
  const a = sql.raw(alias);
  return sql<boolean>`(${a}.status in (${activeStatuses}) and not (${a}.phase = 'background' and not ${a}.background_holds_completion))`;
}

/** The first words of the part of a recovery note that tells the person's answers. */
export const answersHeading =
  "The person settled these questions of yours. Their answers may not have reached you:";

/**
 * Whether a row of `requests` is a question that its agent asked with `ask_person`. Approvals of
 * scripts, commands and operations, a device's needs and sign-ins share the kind, and an approval
 * answers the one call it was asked for. None of them is told in a note or given back like a
 * question, and neither is what nobody knows to be one. `titles`: of calls reported just now.
 */
export const askedByItsAgent = (titles: readonly string[] = []) => sql<boolean>`(
  requests.kind = 'person.question' and requests.mode = 'durable'
  and requests.presentation->>'kind' = 'form' and requests.command is null
  and requests.settlement is null and requests.agent_operation is null
  and requests.script_review is null and requests.call_id not like 'script:%'
  and (requests.presentation->>'title' = any(${titles}) or exists (
    select 1 from tool_calls asked where asked.run_id = requests.originating_run_id
      and asked.tool->>'namespace' = 'opensteer' and asked.tool->>'name' = 'ask_person'
      and asked.arguments->>'title' = requests.presentation->>'title')))`;

/**
 * Whether the tool call `lost` was to bring the answer to a row of `requests`: the ask itself, or a
 * later read of it.
 */
export const bringsAnswer = () => sql<boolean>`(lost.tool->>'namespace' = 'opensteer' and (
  (lost.tool->>'name' = 'ask_person' and lost.arguments->>'title' = requests.presentation->>'title')
  or (lost.tool->>'name' = 'opensteer_request_read'
    and position(requests.id in lost.arguments->>'requestId') > 0)))`;

/**
 * Whether an agent started a turn of this Run with a note that tells the answer to this Request in
 * full. The mark behind the answer says so. Such an answer is delivered, and nothing waits for it.
 */
export const toldWithNote = (
  requestId: RawBuilder<unknown>,
  runId: RawBuilder<unknown>,
) => sql<boolean>`exists (
  select 1 from thread_inputs note_input
  join messages note on note.id = note_input.message_id
  where note_input.run_id = ${runId} and note_input.state = 'delivered'
    and note.author->>'cause' = 'run-recovery'
    and starts_with(note.content->1->>'text', ${answersHeading})
    and position('(Request ' || ${requestId} || ')' in note.content->1->>'text') > 0)`;

/** An answer still on its way to its task, and not told to its agent in a note after a loss. */
export function answerOwed(alias: string): RawBuilder<boolean> {
  return sql<boolean>`(${sql.raw(alias)}.status = 'waiting'
    and not ${toldWithNote(sql.ref("requests.id"), sql.ref("requests.originating_run_id"))})`;
}
