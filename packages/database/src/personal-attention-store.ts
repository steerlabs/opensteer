import {
  type ExecutionNodeId,
  type RequestId,
  runTerminationUnprovenCode,
  taskLineageMaxDepth,
  type ThreadId,
} from "@opensteer/core";
import { sql, type Insertable } from "kysely";
import {
  commitPersonalMutation,
  type PersonalMutation,
  type PersonalMutationTransaction,
} from "./personal-mutation.js";
import type { PersonalAttentionTable } from "./personal-state-schema.js";
import { sidebarTaskSql } from "./sidebar-task.js";
import { publishThreadSummary } from "./thread-status.js";

type Tx = PersonalMutationTransaction;

async function writeAttention(tx: Tx, id: string, row: Insertable<PersonalAttentionTable> | null) {
  if (row) {
    await tx
      .insertInto("personalAttention")
      .values(row)
      .onConflict((conflict) =>
        conflict.column("id").doUpdateSet({
          kind: row.kind,
          threadId: row.threadId,
          sortAt: row.sortAt,
          expiresAt: row.expiresAt,
        }),
      )
      .execute();
  } else await tx.deleteFrom("personalAttention").where("id", "=", id).execute();
}

async function previousAttentionKind(tx: Tx, mutation: PersonalMutation, id: string) {
  const staged = mutation.attentionKind(id);
  if (staged !== undefined) return staged;
  const row = await tx
    .selectFrom("personalAttention")
    .select("kind")
    .where("id", "=", id)
    .executeTakeFirst();
  return row?.kind ?? null;
}

function stageAttention(
  tx: Tx,
  mutation: PersonalMutation,
  id: string,
  row: Insertable<PersonalAttentionTable> | null,
) {
  mutation.stageAttention(id, row?.kind ?? null, () => writeAttention(tx, id, row));
}

/**
 * A pending Request's asker presentation (its node's title and the node it sits within) is read
 * with the Request list; when those change, the list's revision moves so readers reread.
 * Driven from pending Requests, so a node's history is never scanned.
 */
export async function republishAskerRequests(
  tx: Tx,
  mutation: PersonalMutation,
  nodeId: ExecutionNodeId,
  /** The node's title changed, which its children's Requests show as where they sit. */
  childrenToo: boolean,
) {
  const sits = childrenToo ? sql`or node.parent_node_id=${nodeId}` : sql``;
  const asking = await sql`
    with pending as materialized (
      select originating_node_id from requests
      where status='pending' and originating_node_id is not null
    )
    select 1 from pending join execution_nodes node on node.id=pending.originating_node_id
    where node.id=${nodeId} ${sits} limit 1
  `.execute(tx);
  if (asking.rows.length) mutation.pendingRequestsChanged();
}

/**
 * A task's title or placement changed. The Waiting Requests list shows, for each pending Request,
 * the title of every worker task in the delegation chain it holds up, and, when it sits inside a
 * task, the title of the task just below the top one (`via`). So a rename moves the list only if
 * this task is one of those, and a move to the top only if this task lies on a pending Request's
 * way up by parent link. Walks up from pending Requests only.
 */
export async function republishPendingRequestsShowing(
  tx: Tx,
  threadId: ThreadId,
  change: "title" | "placement",
) {
  const shown = await sql<{ shown: boolean }>`
    with recursive pending as materialized (
      select requests.id as request_id,requests.originating_thread_id,runs.assignment_id
      from requests left join runs on runs.id=requests.originating_run_id
      where requests.status='pending'
    ), chain(request_id, id, depth) as (
      select request_id, assignment_id, 0 from pending where assignment_id is not null
      union all
      select chain.request_id, held.parent_assignment_id, chain.depth + 1
      from chain join delegations held on held.id=chain.id
      where held.parent_assignment_id is not null
    ), links as materialized (
      select chain.request_id, chain.depth, held.child_thread_id, held.parent_thread_id
      from chain join delegations held on held.id=chain.id
    ), outermost as (
      select pending.request_id, coalesce((
        select links.parent_thread_id from links where links.request_id=pending.request_id
        order by links.depth desc limit 1
      ), pending.originating_thread_id) as thread_id
      from pending
    ), lineage(request_id, thread_id, parent_id, depth) as (
      select outermost.request_id, t.id, t.parent_thread_id, 0
      from outermost join threads t on t.id=outermost.thread_id
      union all
      select lineage.request_id, t.id, t.parent_thread_id, lineage.depth + 1
      from lineage join threads t on t.id=lineage.parent_id
      where lineage.depth < ${taskLineageMaxDepth}
    ), stops as (
      select request_id, min(depth) as depth from lineage
      where parent_id is null group by request_id
    ), via as (
      select lineage.thread_id from lineage join stops using (request_id)
      where lineage.depth = stops.depth - 1
    )
    select exists (
      ${
        change === "title"
          ? sql`select 1 from links where child_thread_id=${threadId}
              union all select 1 from via where thread_id=${threadId}`
          : sql`select 1 from lineage where thread_id=${threadId}`
      }
    ) as shown
  `.execute(tx);
  if (!shown.rows[0]?.shown) return;
  await commitPersonalMutation(tx, async (_tx, mutation) => mutation.pendingRequestsChanged());
}

export async function refreshRequestAttention(
  tx: Tx,
  mutation: PersonalMutation,
  requestId: RequestId,
) {
  const source = await tx
    .selectFrom("requests")
    .select(["id", "kind", "status", "originatingThreadId", "originatingRunId", "createdAt"])
    .where("id", "=", requestId)
    .executeTakeFirst();
  if (!source) throw new Error("The Request must be refreshed before deleting its source");
  const id = `request:${requestId}`;
  const previous = await previousAttentionKind(tx, mutation, id);
  const pending = source.status === "pending";
  const delta = Number(pending) - Number(previous !== null);
  if (delta) {
    if (source.originatingThreadId) mutation.touchThread(source.originatingThreadId);
    mutation.count("pendingRequestCount", delta);
  }
  if (pending || previous) {
    mutation.pendingRequestsChanged();
    stageAttention(
      tx,
      mutation,
      id,
      pending
        ? {
            id,
            kind: "request",
            requestId,
            threadId: source.originatingThreadId,
            sortAt: source.createdAt,
            expiresAt: null,
          }
        : null,
    );
  }
  mutation.react({
    type: "requestChanged",
    requestId,
    kind: source.kind,
    status: source.status,
    opened: pending && previous === null,
    threadId: source.originatingThreadId,
    runId: source.originatingRunId,
  });
}

export const unreadTaskSql = sql<boolean>`(select ${sidebarTaskSql("t")} and status<>'archived'
    and removed_at is null
    and greatest(latest_run_completed_at, latest_direct_message_at,marked_unread_at) is not null
    and (last_visited_at is null or greatest(latest_run_completed_at, latest_direct_message_at,marked_unread_at)>last_visited_at)
  from threads t left join thread_visits v on v.thread_id=t.id and v.user_id=t.created_by
  where t.id=threads.id)`;

export async function unreadTaskContribution(tx: Tx, threadId: ThreadId) {
  const unread = await tx
    .selectFrom("threads")
    .select(unreadTaskSql.as("unread"))
    .where("id", "=", threadId)
    .executeTakeFirst();
  return Number(unread?.unread ?? false);
}

/**
 * The Run aliased `run` is a chat's own (`Thread.chat`): nobody wrote in it, so nobody waits for
 * its reply and it is not said to them. What it sends them stands on its own, and a failure is
 * theirs to hear of, once until a Run succeeds (`RunFailure.repeated`). What counts as unread, is
 * notified and stands in the conversation all ask it here.
 */
export function quietChatRun(run: string) {
  return sql<boolean>`((${sql.ref(`${run}.status`)}<>'failed'
      or coalesce(${sql.ref(`${run}.failure`)} ? 'repeated', false))
    and not ${sql.ref(`${run}.person_waited`)}
    and exists (select 1 from threads chat where chat.id=${sql.ref(`${run}.thread_id`)} and chat.chat))`;
}

/**
 * When the end of the Run aliased `run` is news to its task's owner, or null.
 * Completed Runs and genuine failures are news. Interrupted Runs (whether
 * stopped by the person, locally on the Runner, by shared-engine retirement, or
 * by cancellation) and unproven stop holds (`execution_termination_unproven`)
 * are not news. A task's `latest_run_completed_at` is this for its latest Run (in a chat, the
 * latest that is not the chat's own and did not end on what the person had been told already), and
 * unread compares it with the owner's visit.
 */
export function runNewsAt(run: string) {
  const status = sql.ref(`${run}.status`);
  return sql<Date | null>`case when ${status}='completed' or (${status}='failed'
    and ${sql.ref(`${run}.failure`)}->>'code' is distinct from ${sql.lit(runTerminationUnprovenCode)})
    then ${sql.ref(`${run}.completed_at`)} end`;
}

export async function refreshLatestRunCompletion(
  tx: Tx,
  mutation: PersonalMutation,
  threadId: ThreadId,
  before: number,
  /** The caller changed nothing else unread depends on, so an unchanged completion keeps it. */
  onlyCompletion = false,
): Promise<{ readonly latestRunCompletedAt: Date | null } | undefined> {
  const completion = sql<Date | null>`(select ${runNewsAt("runs")}
      from runs where thread_id=${threadId} and maintenance is null and run_ordinal >= threads.rewind_ordinal
        and not ${quietChatRun("runs")}
        and not exists (select 1 from messages told where told.id = runs.terminal_reply_message_id
          and told.addressed_to_user_id is not null)
      order by run_ordinal desc limit 1)`;
  const changed = await tx
    .updateTable("threads")
    .set({ latestRunCompletedAt: completion, revision: mutation.sequence })
    .where("id", "=", threadId)
    .where(sql<boolean>`latest_run_completed_at is distinct from ${completion}`)
    .returning("latestRunCompletedAt")
    .executeTakeFirst();
  if (!changed && onlyCompletion) return undefined;
  const delta = (await unreadTaskContribution(tx, threadId)) - before;
  if (delta) mutation.count("unreadTaskCount", delta);
  if (delta || changed) await publishThreadSummary(tx, threadId);
  return changed;
}
