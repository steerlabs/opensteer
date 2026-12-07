import {
  OpensteerError,
  agentDelegationMaxDepth,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { runLiveAssignment } from "./work-predicates.js";
import type { DatabaseSchema } from "./schema.js";

/**
 * Where a person finds a Thread by parent link: the Thread at the top of its parent links, itself
 * when it has no parent. `via` is the Thread just below that one on the way down, null when the
 * Thread is its own place.
 */
export async function topLevelThread(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<{ readonly threadId: ThreadId; readonly via: ThreadId | null } | null> {
  const result = await sql<{ threadId: ThreadId; via: ThreadId | null }>`
    with recursive lineage as (
      select t.id, t.parent_thread_id, 0 as depth, array[t.id::text] as path
      from threads t where t.id = ${threadId}
      union all
      select t.id, t.parent_thread_id, l.depth + 1, l.path || t.id::text
      from lineage l join threads t on t.id = l.parent_thread_id
      where l.depth < 64 and not t.id::text = any(l.path)
    )
    select l.id as "threadId", case when l.depth > 0 then l.path[l.depth] end as via
    from lineage l
    where l.parent_thread_id is null order by l.depth limit 1
  `.execute(database);
  return result.rows[0] ?? null;
}

/** Whether `ancestorId` is above `threadId` by parent link, never the Thread itself. */
export async function descendsByParentLink(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
  ancestorId: ThreadId,
): Promise<boolean> {
  if (threadId === ancestorId) return false;
  const result = await sql<{ found: boolean }>`
    with recursive lineage as (
      select t.parent_thread_id as id, 1 as depth from threads t where t.id = ${threadId}
      union all
      select t.parent_thread_id, l.depth + 1
      from lineage l join threads t on t.id = l.id
      where l.depth < 64 and t.parent_thread_id is not null
    )
    select exists (select 1 from lineage where id = ${ancestorId}) as found
  `.execute(database);
  return result.rows[0]?.found === true;
}

/**
 * What is above `threadId` in delegation. Above a Thread are the task it is placed in and the
 * delegator of the assignment it is serving: usually the same
 * Thread, two when a task inside one task is working for another, and the delegator alone for a
 * task at the top. `threadIds` is each Thread once, nearest first, never the Thread itself;
 * `runIds` the Runs whose delegations lead up from it; `depth` the longest way up.
 */
export async function delegationAbove(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<{
  readonly threadIds: ThreadId[];
  readonly runIds: RunId[];
  readonly depth: number;
}> {
  const { rows } = await sql<{
    id: ThreadId;
    depth: number;
    cycle: boolean;
    runId: RunId | null;
  }>`
    with recursive above as (
      select t.id, 0 as depth, array[t.id::text] as path, false as cycle, null::text as "runId"
      from threads t where t.id = ${threadId}
      union all
      select next.id, a.depth + 1, a.path || next.id::text, next.id::text = any(a.path), next.run_id
      from above a join threads t on t.id = a.id
      cross join lateral (
        select up.id, max(up.run_id) as run_id from (
          select t.parent_thread_id as id, null::text as run_id
          union all
          select d.parent_thread_id, d.parent_run_id::text from delegations d
          where d.child_thread_id = t.id and ${runLiveAssignment("d")}
        ) up where up.id is not null group by up.id
      ) next
      where not a.cycle and a.depth < 64
    )
    select id, depth, cycle, "runId" from above order by depth
  `.execute(database);
  if (rows.length === 0)
    throw new OpensteerError({ code: "internal", message: "Thread lineage is incomplete" });
  if (rows.some((row) => row.cycle))
    throw new OpensteerError({ code: "internal", message: "Thread lineage contains a cycle" });
  const above = rows.slice(1);
  return {
    threadIds: [...new Set(above.map((row) => row.id))],
    runIds: [...new Set(above.flatMap((row) => (row.runId ? [row.runId] : [])))],
    depth: above.at(-1)?.depth ?? 0,
  };
}

/** The Threads above `threadId` in delegation (`delegationAbove`). */
export async function threadsAbove(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<ThreadId[]> {
  return (await delegationAbove(database, threadId)).threadIds;
}

/** How many Threads deep `threadId` is in delegation, by its longest way up (`delegationAbove`). */
export async function delegationDepth(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
): Promise<number> {
  return (await delegationAbove(database, threadId)).depth;
}

/** A new task linked under this one would stay within the delegation depth. */
export async function assertDelegationDepth(
  transaction: Kysely<DatabaseSchema>,
  parentThreadId: ThreadId,
): Promise<void> {
  if ((await delegationDepth(transaction, parentThreadId)) + 1 > agentDelegationMaxDepth)
    throw new OpensteerError({
      code: "conflict",
      details: {
        maxDelegationDepth: agentDelegationMaxDepth,
      },
      message: `Agent delegation cannot exceed ${agentDelegationMaxDepth} parent-child levels`,
    });
}
