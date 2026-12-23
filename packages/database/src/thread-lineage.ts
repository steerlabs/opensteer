import {
  OpensteerError,
  taskLineageMaxDepth,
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
      where l.depth < ${taskLineageMaxDepth} and not t.id::text = any(l.path)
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
      where l.depth < ${taskLineageMaxDepth} and t.parent_thread_id is not null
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
  // Each link up once (`union`), so two parents per level cost two rows per level, not a row for
  // every way up. The levels are counted below, where a cycle shows as a way longer than the graph.
  const { rows } = await sql<{ id: ThreadId; childId: ThreadId | null; runId: RunId | null }>`
    with recursive above(id, child_id, run_id) as (
      select t.id, null::text, null::text from threads t where t.id = ${threadId}
      union
      select up.id, t.id, up.run_id
      from above a join threads t on t.id = a.id
      cross join lateral (
        select t.parent_thread_id as id, null::text as run_id
        union all
        select d.parent_thread_id, d.parent_run_id from delegations d
        where d.child_thread_id = t.id and ${runLiveAssignment("d")}
      ) up where up.id is not null
    )
    select id, child_id as "childId", run_id as "runId" from above
  `.execute(database);
  if (rows.length === 0)
    throw new OpensteerError({ code: "internal", message: "Thread lineage is incomplete" });
  const links = new Map<ThreadId, { readonly id: ThreadId; readonly runId: RunId | null }[]>();
  for (const { id, childId, runId } of rows)
    if (childId) links.set(childId, [...(links.get(childId) ?? []), { id, runId }]);
  const threadIds = new Set<ThreadId>();
  const runIds = new Set<RunId>();
  let depth = 0;
  for (let level = new Set([threadId]); ; depth++) {
    const up = [...level].flatMap((id) => links.get(id) ?? []);
    if (up.length === 0) return { threadIds: [...threadIds], runIds: [...runIds], depth };
    // Every Thread on a way up but the last has links, so a longer way passes one of them twice.
    if (depth >= links.size)
      throw new OpensteerError({ code: "internal", message: "Thread lineage contains a cycle" });
    for (const { id, runId } of up) {
      threadIds.add(id);
      if (runId) runIds.add(runId);
    }
    level = new Set(up.map(({ id }) => id));
  }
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

/** A new task under this one can still be followed all the way up (`taskLineageMaxDepth`). */
export async function assertDelegationDepth(
  transaction: Kysely<DatabaseSchema>,
  parentThreadId: ThreadId,
): Promise<void> {
  if ((await delegationDepth(transaction, parentThreadId)) >= taskLineageMaxDepth)
    throw new OpensteerError({
      code: "conflict",
      details: {
        maxDelegationDepth: taskLineageMaxDepth,
      },
      message: `This task already has ${taskLineageMaxDepth} tasks above it, the most Opensteer can follow. Do this work here, or finish and let a task above delegate it.`,
    });
}
