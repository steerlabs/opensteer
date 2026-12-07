import type { AssignmentId, ThreadId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { outstandingDelegation } from "./work-predicates.js";

export interface DelegationEdge {
  readonly id: AssignmentId;
  readonly childThreadId: ThreadId;
  readonly parentThreadId: ThreadId;
}

export async function collectDelegationTree(
  database: Kysely<DatabaseSchema>,
  root: ThreadId,
  kind: "outstanding" | "open-assignments" = "outstanding",
): Promise<readonly DelegationEdge[]> {
  // Done follows open assignment lineage from work the root serves or handed out.
  // Stop follows the live task graph, including follow-ups after assignment settlement.
  const seed =
    kind === "open-assignments"
      ? sql`d.status = 'open' and (d.child_thread_id = ${root} or d.parent_thread_id = ${root})`
      : sql`d.parent_thread_id = ${root} and ${outstandingDelegation("d")}`;
  const next =
    kind === "open-assignments"
      ? sql`d.parent_assignment_id = parent.id and d.status = 'open'`
      : sql`d.parent_thread_id = parent.child_thread_id and ${outstandingDelegation("d")}`;
  return (
    await sql<DelegationEdge>`
      with recursive tree as (
        select d.id, d.child_thread_id, d.parent_thread_id from delegations d where ${seed}
        union
        select d.id, d.child_thread_id, d.parent_thread_id from delegations d
        join tree parent on ${next}
      ) select * from tree order by id
    `.execute(database)
  ).rows;
}

/** Only admitted parents can introduce more children. An alternate admitted path can still reach a child. */
export async function admittedDelegationTree(
  root: ThreadId,
  edges: readonly DelegationEdge[],
  admits: (threadId: ThreadId) => boolean | Promise<boolean>,
) {
  const children = new Map<ThreadId, DelegationEdge[]>();
  for (const edge of edges) {
    const existing = children.get(edge.parentThreadId);
    if (existing) existing.push(edge);
    else children.set(edge.parentThreadId, [edge]);
  }
  const seen = new Set([root]);
  const reached = new Set([root]);
  for (const parent of reached) {
    for (const { childThreadId } of children.get(parent) ?? []) {
      if (seen.has(childThreadId)) continue;
      seen.add(childThreadId);
      if (await admits(childThreadId)) reached.add(childThreadId);
    }
  }
  return {
    threadIds: [...reached].sort(),
    edges: edges.filter(
      ({ parentThreadId, childThreadId }) =>
        reached.has(parentThreadId) && reached.has(childThreadId),
    ),
  };
}
