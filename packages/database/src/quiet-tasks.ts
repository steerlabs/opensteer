import { nonTerminalRunStatuses, type ThreadId, type UserId } from "@opensteer/core";
import { sql, type Kysely, type RawBuilder } from "kysely";
import { threadUnreadPredicate } from "./thread-visits.js";
import { hasBackgroundWork } from "./background-work-store.js";
import type { DatabaseSchema } from "./schema.js";
import { sidebarTaskSql } from "./sidebar-task.js";

/**
 * A task the Host may move to Done for its creator: finished, read, holding
 * no work and asking nothing, untouched for as many days as its creator chose.
 * A Stop's hold counts only for the messages it holds, which are work.
 * Touched means the Host last changed it (a reply, a rename, a reopen, a move) or
 * its creator last acknowledged newer work. A pinned task stays until its person
 * moves it, and a chat (`Thread.chat`) has no end to be moved at.
 * Reads `thread`, its creator as `person` and their visit as `visit`.
 */
function quietTask(now: Date): RawBuilder<boolean> {
  return sql<boolean>`${sidebarTaskSql("thread")} and thread.done_at is null
    and thread.snoozed_until is null
    and not thread.pinned
    and not thread.chat
    and thread.status = 'idle'
    and not ${hasBackgroundWork("thread")}
    and person.disabled_at is null and settings.quiet_task_days > 0
    and greatest(thread.updated_at, visit.updated_at)
      <= ${now}::timestamptz - make_interval(days => settings.quiet_task_days)
    and not exists (
      select 1 from triggers where anchor_thread_id = thread.id and status in ('active', 'paused'))
    and not exists (
      select 1 from runs where thread_id = thread.id
        and status in (${sql.join(nonTerminalRunStatuses.map((status) => sql`${status}`))}))
    and not exists (
      select 1 from thread_inputs where thread_id = thread.id
        and state in ('pending', 'claimed', 'unknown') and policy <> 'report')
    and not exists (
      select 1 from delegations where status = 'open'
        and (child_thread_id = thread.id or parent_thread_id = thread.id))
    and not exists (
      select 1 from requests where originating_thread_id = thread.id and status = 'pending')
    and not ${threadUnreadPredicate(
      sql<Date | null>`greatest(thread.latest_run_completed_at, thread.latest_direct_message_at,thread.marked_unread_at)`,
      sql`visit.last_visited_at`,
    )}`;
}
const quietTaskSource = sql`threads thread
  join personal_settings settings on settings.owner_id = thread.created_by
  join users person on person.id = settings.owner_id
  left join thread_visits visit
    on visit.thread_id = thread.id and visit.user_id = thread.created_by`;
export interface QuietTaskCandidate {
  readonly threadId: ThreadId;
  readonly createdBy: UserId;
  /** When it was last changed, which names this quiet spell: a later touch starts another. */
  readonly updatedAt: Date;
}

/** Quiet tasks after `after`, by id. Unlocked: `setThreadDone` checks again under its locks. */
export async function listQuietTasks(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly now: Date;
    readonly after?: ThreadId;
    readonly limit: number;
  },
): Promise<readonly QuietTaskCandidate[]> {
  const rows = await sql<QuietTaskCandidate>`
    select thread.id as thread_id, thread.created_by, thread.updated_at
    from ${quietTaskSource}
    where ${quietTask(input.now)}
      -- The shortest choice, so the planner can range-scan threads_quiet_candidates.
      and thread.updated_at <= ${input.now}::timestamptz - interval '1 day'
      ${input.after ? sql`and thread.id > ${input.after}` : sql``}
    order by thread.id
    limit ${input.limit}
  `.execute(database);
  return rows.rows;
}
export async function threadIsQuiet(
  database: Kysely<DatabaseSchema>,
  threadId: ThreadId,
  now: Date,
): Promise<boolean> {
  const row = await sql<{
    quiet: boolean;
  }>`
    select ${quietTask(now)} as quiet from ${quietTaskSource} where thread.id = ${threadId}
  `.execute(database);
  return row.rows[0]?.quiet === true;
}
