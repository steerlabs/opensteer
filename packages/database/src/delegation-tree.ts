import type { AssignmentId, ThreadId } from "@opensteer/core";
import { sql, type Kysely, type RawBuilder } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { chatAutomationTasks } from "./standing-automation.js";
import { reachableDelegation } from "./work-predicates.js";

export interface DelegationEdge {
  readonly id: AssignmentId;
  readonly childThreadId: ThreadId;
  readonly parentThreadId: ThreadId;
}

const treeOf = (seed: RawBuilder<unknown>, next: RawBuilder<unknown>) => sql`tree as (
  select d.id, d.child_thread_id, d.parent_thread_id from delegations d where ${seed}
  union
  select d.id, d.child_thread_id, d.parent_thread_id from delegations d
  join tree parent on ${next}
)`;

/** What Stop of `root` follows: the live task graph, follow-ups after assignment settlement too. */
export async function collectDelegationTree(
  database: Kysely<DatabaseSchema>,
  root: ThreadId,
): Promise<readonly DelegationEdge[]> {
  const tree = treeOf(
    sql`d.parent_thread_id = ${root} and ${reachableDelegation("d")}`,
    sql`d.parent_thread_id = parent.child_thread_id and ${reachableDelegation("d")}`,
  );
  const { rows } = await sql<DelegationEdge>`
    with recursive ${tree} select * from tree order by id
  `.execute(database);
  return rows;
}

/**
 * What Done of `root` ends beside it: the tasks a chat's automations run in (`chatAutomationTasks`),
 * and the open assignments that it and these serve or handed out, with every open one beneath.
 */
export async function collectDoneTree(
  database: Kysely<DatabaseSchema>,
  root: ThreadId,
): Promise<{
  readonly assignments: readonly DelegationEdge[];
  readonly ownTasks: readonly ThreadId[];
}> {
  const roots = sql`any(array(select id from roots))`;
  const tree = treeOf(
    sql`d.status = 'open' and (d.child_thread_id = ${roots} or d.parent_thread_id = ${roots})`,
    sql`d.parent_assignment_id = parent.id and d.status = 'open'`,
  );
  const { rows } = await sql<
    Omit<DelegationEdge, "id"> & { readonly id: DelegationEdge["id"] | null }
  >`
    with recursive roots as (select ${root}::text as id union all ${chatAutomationTasks(root)}), ${tree}
    select * from tree
    union all select null, id, ${root} from roots where id <> ${root}
    order by id, child_thread_id
  `.execute(database);
  return {
    assignments: rows.flatMap(({ id, ...edge }) => (id === null ? [] : { id, ...edge })),
    ownTasks: rows.flatMap(({ id, childThreadId }) => (id === null ? [childThreadId] : [])),
  };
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
