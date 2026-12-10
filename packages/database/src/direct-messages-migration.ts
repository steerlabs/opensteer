import { sql, type Kysely } from "kysely";
import { sidebarTaskSql } from "./sidebar-task.js";

export const directMessagesMigrationName = "0198_direct_messages";

/**
 * Direct messages (`send_to_person`) ride on transcript cards with `direct: true` so clients draw
 * them as standalone messages instead of folding them into their Run's steps, and threads track
 * `latest_direct_message_at` so mid-run and automation direct messages mark tasks unread before
 * any Run completes. Existing rows are backfilled from `messages.addressed_to_user_id`, and the
 * sync epoch rotates so apps holding cached cards refresh cleanly.
 */
export async function applyDirectMessages(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table threads
      add column if not exists latest_direct_message_at timestamptz;
  `.execute(database);
  await sql`
    update transcript_items item
      set view = item.view || '{"direct":true}'::jsonb
      from messages m
      where item.kind = 'message'
        and item.message_id = m.id
        and m.addressed_to_user_id is not null
        and coalesce((item.view->>'direct')::boolean, false) is false;
  `.execute(database);
  await sql`
    update threads t
      set latest_direct_message_at = direct.latest_at
      from (
        select thread_id, date_trunc('milliseconds', max(created_at)) as latest_at
        from messages
        where addressed_to_user_id is not null and published
        group by thread_id
      ) direct
      where t.id = direct.thread_id
        and t.latest_direct_message_at is distinct from direct.latest_at;
  `.execute(database);
  await sql`
    update client_sync_state set
      epoch = gen_random_uuid(),
      unread_task_count = (
        select count(*)
        from threads t
        left join thread_visits v on v.thread_id = t.id and v.user_id = t.created_by
        where ${sidebarTaskSql("t")}
          and t.status <> 'archived'
          and t.removed_at is null
          and greatest(t.latest_run_completed_at, t.latest_direct_message_at) is not null
          and (
            v.last_visited_at is null
            or greatest(t.latest_run_completed_at, t.latest_direct_message_at) > v.last_visited_at
          )
      );
  `.execute(database);
}
