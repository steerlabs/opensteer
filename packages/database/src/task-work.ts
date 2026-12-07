import {
  deriveTaskWork,
  nonTerminalRunStatuses,
  type TaskWork,
  type TaskWorkChild,
  type TaskWorkFacts,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type RawBuilder } from "kysely";
import type { PersonalMutationTransaction } from "./personal-mutation.js";
import { connectionRequests } from "./request-agent-response.js";
import type { ThreadCallerAuthority } from "./thread-caller.js";
import { readerSees, type TaskReader } from "./task-reader.js";
import { outstandingDelegation, runHoldsCompletion } from "./work-predicates.js";

const activeStatuses = sql.join(nonTerminalRunStatuses.map((status) => sql.lit(status)));
const alwaysVisible = () => sql<boolean>`true`;

export function readTaskWork(
  tx: PersonalMutationTransaction,
  threadIds: readonly ThreadId[],
  opts?: { readonly visibleThreadIds?: ReadonlySet<ThreadId> },
) {
  const visibleIds = opts?.visibleThreadIds && [...opts.visibleThreadIds];
  const visible = visibleIds
    ? (id: string) => sql<boolean>`${sql.ref(id)} = any(${visibleIds}::text[])`
    : alwaysVisible;
  return readWork(tx, threadIds, [], visible);
}

/** Resolve the caller's visible set on each edge, without scanning all tasks in their Home. */
export async function readAgentTaskWork(
  tx: PersonalMutationTransaction,
  threadIds: readonly ThreadId[],
  options: {
    readonly ownerId: UserId;
    readonly reader: TaskReader;
    readonly lineageConnectionId?: string;
    readonly nativeOnly?: boolean;
    readonly connectionAuthority?: Extract<ThreadCallerAuthority, { kind: "connection" }>;
  },
) {
  if (!threadIds.length) return new Map<ThreadId, TaskWork>();
  const requests = options.connectionAuthority
    ? await connectionRequests(tx, options.connectionAuthority, { ownerVerified: true })
    : undefined;
  return readWork(
    tx,
    threadIds,
    [],
    (id) => sql<boolean>`exists (
    select 1 from threads as visible
    where visible.id = ${sql.ref(id)}
      and visible.created_by = ${options.ownerId}
      and visible.removed_at is null
      ${options.nativeOnly ? sql`and visible.worker = 'native'` : sql``}
      ${
        options.lineageConnectionId === undefined
          ? sql``
          : sql`and visible.origin_connection_id = ${options.lineageConnectionId}`
      }
      and ${readerSees(options.reader, sql.ref("visible.origin_connection_id"))}
  )`,
    requests
      ? sql<boolean>`t.pending_request_count > 0 and exists (
          ${requests
            .clearSelect()
            .select("id")
            .where("originatingThreadId", "=", sql<ThreadId>`t.id`)
            .where("status", "=", "pending")}
        )`
      : undefined,
  );
}

/** Read dirty tasks, their outstanding ancestors, and any summaries this commit is publishing. */
export function readTaskWorkClosure(
  tx: PersonalMutationTransaction,
  subtreeIds: readonly ThreadId[],
  ownIds: readonly ThreadId[] = [],
) {
  return readWork(tx, ownIds, subtreeIds, alwaysVisible);
}

interface WorkRow {
  readonly id: ThreadId;
  readonly inputQueuePaused: boolean | null;
  readonly status: NonNullable<TaskWorkFacts["ownRun"]>["status"] | null;
  readonly phase: NonNullable<TaskWorkFacts["ownRun"]>["phase"] | null;
  readonly holdsCompletion: boolean | null;
  readonly stopping: boolean | null;
  readonly subagents: number;
  readonly commands: number;
  readonly children: TaskWorkChild[];
}

async function readWork(
  tx: PersonalMutationTransaction,
  threadIds: readonly ThreadId[],
  subtreeIds: readonly ThreadId[],
  visible: (id: string) => RawBuilder<boolean>,
  needsYou = sql<boolean>`t.pending_request_count > 0`,
): Promise<Map<ThreadId, TaskWork>> {
  if (!threadIds.length && !subtreeIds.length) return new Map();
  const { rows } = await sql<WorkRow>`
    with recursive
    ${
      subtreeIds.length
        ? sql`
      ancestors(id) as (
        select unnest(${subtreeIds}::text[])
        union
        select d.parent_thread_id
        from ancestors a
        join delegations d on d.child_thread_id = a.id
        where ${outstandingDelegation("d")}
      ),
    `
        : sql``
    }
    roots(id) as (
      select distinct requested.id
      from unnest(${threadIds}::text[]) as requested(id)
      where ${visible("requested.id")}
      ${subtreeIds.length ? sql`union select id from ancestors` : sql``}
    ),
    direct as (
      select d.parent_thread_id, d.child_thread_id, d.status <> 'open' as owed
      from roots
      join delegations d on d.parent_thread_id = roots.id
      where ${outstandingDelegation("d")} and ${visible("d.child_thread_id")}
    ),
    subtree(parent_id, child_id, id) as (
      select parent_thread_id, child_thread_id, child_thread_id from direct where not owed
      union
      select s.parent_id, s.child_id, d.child_thread_id
      from subtree s
      join delegations d on d.parent_thread_id = s.id
      where ${outstandingDelegation("d")} and ${visible("d.child_thread_id")}
    ),
    activity as (
      select s.parent_id, s.child_id,
        bool_or(${needsYou}) as needs_you,
        bool_or(t.status in ('running','waiting') or exists (
          select 1 from delegations d
          where d.parent_thread_id = s.id and ${outstandingDelegation("d")}
            and d.status <> 'open' and ${visible("d.child_thread_id")}
        )) as working
      from subtree s
      join threads t on t.id = s.id
      group by s.parent_id, s.child_id
    ),
    children as (
      select d.parent_thread_id,
        array_agg(case
          when d.owed then 'working'
          when a.needs_you then 'needsYou'
          when a.working then 'working'
          else 'stalled' end) as classifications
      from direct d
      left join activity a on a.parent_id = d.parent_thread_id and a.child_id = d.child_thread_id
      group by d.parent_thread_id
    )
    select roots.id, t.input_queue_paused as "inputQueuePaused", r.status, r.phase,
      r.holds_completion as "holdsCompletion", r.stopping,
      n.subagents, n.commands, coalesce(c.classifications, '{}'::text[]) as children
    from roots
    left join threads t on t.id = roots.id
    left join children c on c.parent_thread_id = roots.id
    left join lateral (
      select r.id, r.status, r.phase, ${runHoldsCompletion("r")} as holds_completion,
        (r.finish_intent is not null or exists (
          select 1 from commands c
          where c.run_id = r.id and c.type = 'run.interrupt'
            and c.status in ('pending','dispatched')
        )) as stopping
      from runs r
      where r.thread_id = roots.id and r.status in (${activeStatuses}) and r.maintenance is null
      order by r.run_ordinal
      limit 1
    ) r on true
    cross join lateral (
      select count(*) filter (where n.kind = 'subagent')::int as subagents,
        count(*) filter (where n.kind = 'task')::int as commands
      from execution_nodes n
      where n.run_id = r.id and n.status = 'running'
    ) n
  `.execute(tx);
  return new Map(
    rows.map((row) => [
      row.id,
      deriveTaskWork({
        ownRun:
          row.status && row.phase
            ? {
                status: row.status,
                phase: row.phase,
                holdsCompletion: row.holdsCompletion === true,
                stopping: row.stopping === true,
              }
            : null,
        inputQueuePaused: row.inputQueuePaused === true,
        liveNodes: { subagents: row.subagents, commands: row.commands },
        children: row.children,
      }),
    ]),
  );
}
