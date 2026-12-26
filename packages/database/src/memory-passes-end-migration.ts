import { sql, type Kysely } from "kysely";

export const memoryPassesEndMigrationName = "0267_memory_passes_end_contract";

/**
 * The Home's own memory passes end. Memory stays what it was, files in Agent home; a personal
 * manager, an ordinary task, keeps it from here on.
 *
 * - Each pass's automation is archived, and a firing of it that was never sent is cancelled.
 * - A wake still waiting in its worker is taken back. A Run queued for one and never started ends
 *   through the start-up finish drain, as any queued Run ends. One already under way finishes.
 * - What a pass asked is cancelled, as Done cancels it, but for what a Run under way waits on: that
 *   ends with the Run.
 * - The workers move to Done with their whole history. The first passes ran in ordinary tasks
 *   (`task`): they become the background jobs they were, which no list has, unless the person wrote
 *   there. Such a task is theirs, and stays among their Done ones.
 *
 * The role that set the passes apart goes last, with the reason only they waited for.
 */
export async function applyMemoryPassesEnd(database: Kysely<unknown>): Promise<void> {
  await sql`
    create temporary table memory_pass_ended on commit drop as
      select id as trigger_id, anchor_thread_id as thread_id
      from triggers where system_role is not null;

    do $end$ declare
      ended constant jsonb := '{"code":"canceled_by_archive","message":"Memory passes ended with this update."}';
    begin
      if not exists (select 1 from memory_pass_ended) then return; end if;

      update triggers set status = 'archived', next_fire_at = null, pause_reason = null,
          paused_at = null, paused_by = null, paused_by_connection_id = null,
          paused_by_thread_id = null, updated_at = now()
        where id in (select trigger_id from memory_pass_ended);

      with unsent as (
        update commands c set status = 'failed', last_error = ended, updated_at = now()
        from trigger_occurrences o
        where o.command_id = c.id and o.status = 'pending' and c.status = 'pending'
          and o.trigger_id in (select trigger_id from memory_pass_ended)
        returning c.id
      )
      update trigger_occurrences o set status = 'canceled', error = ended, completed_at = now(),
          updated_at = now()
        from unsent where o.command_id = unsent.id;

      update thread_inputs i set state = 'cancelled', cancel_reason = 'withdrawn', updated_at = now()
        where i.state = 'pending' and i.run_id is null
          and i.thread_id in (select thread_id from memory_pass_ended)
          and i.authority_source->>'kind' = 'trigger-occurrence';

      -- A Home crossing the current-state conversion has no finish drain to read this yet.
      if exists (select 1 from client_sync_state s where s.ready) then
        update runs r set finish_intent = jsonb_build_object(
            'attemptId', null, 'bindingGeneration', null, 'mode', 'host',
            'outcome', 'interrupted', 'replyMessageId', null,
            'completedAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'queuedInputCancellation', 'seed-input')
          from thread_inputs i
          where i.message_id = r.seed_input_id and r.finish_intent is null
            and (r.status = 'queued' or (r.status = 'starting' and r.binding_generation is null))
            and r.thread_id in (select thread_id from memory_pass_ended)
            and i.authority_source->>'kind' = 'trigger-occurrence';
      end if;

      with ended_requests as (
        update requests r set status = 'cancelled', cancellation_reason = 'thread-archived',
            resolved_at = now(), resolved_by = null
          where r.status = 'pending'
            and r.originating_thread_id in (select thread_id from memory_pass_ended)
            and not (r.mode = 'live' and exists (select 1 from runs under_way
              where under_way.id = r.originating_run_id and under_way.finish_intent is null
                and under_way.status in ('starting', 'running', 'waiting')))
          returning r.id, r.response_command_id
      ), unanswered as (
        update commands c set status = 'failed', updated_at = now(),
            last_error = '{"message":"The Request was cancelled before its response completed"}'
          from ended_requests where c.id = ended_requests.response_command_id
            and c.type = 'request.respond' and c.status in ('pending', 'dispatched', 'unknown')
      )
      delete from personal_attention where kind = 'request'
        and request_id in (select id from ended_requests);
      update requests set response_command_id = null where response_command_id is not null
        and status = 'cancelled'
        and originating_thread_id in (select thread_id from memory_pass_ended);

      update threads t set
          pending_request_count = (select count(*)::int from requests r
            where r.originating_thread_id = t.id and r.status = 'pending'),
          pinned = false, snoozed_until = null, updated_at = now(),
          done_reason = case when done_at is null then 'quiet' else done_reason end,
          done_by = case when done_at is null then 'quiet' else done_by end,
          done_at = coalesce(done_at, now())
        where id in (select thread_id from memory_pass_ended);
      update threads t set
          purpose = case when wrote.wrote then 'task' else 'background-job' end,
          group_id = case when wrote.wrote then t.group_id end
        from (select e.thread_id, exists (select 1 from messages m where m.thread_id = e.thread_id
            and m.author->>'kind' = 'human') as wrote from memory_pass_ended e) wrote
        where t.id = wrote.thread_id;

      -- Their rows left the lists the clients hold, and one that was listed may have been unread.
      update client_sync_state set epoch = gen_random_uuid(), pending_request_count = (
        select count(*)::int from personal_attention where kind = 'request'
      ), unread_task_count = (
        select count(*)::int from threads t
        left join thread_visits v on v.thread_id = t.id and v.user_id = t.created_by
        where t.purpose = 'task' and t.parent_thread_id is null and t.status <> 'archived'
          and t.removed_at is null
          and greatest(t.latest_run_completed_at, t.latest_direct_message_at, t.marked_unread_at)
            is not null
          and (v.last_visited_at is null or greatest(t.latest_run_completed_at,
            t.latest_direct_message_at, t.marked_unread_at) > v.last_visited_at)
      );
    end $end$;

    drop table memory_pass_ended;
    -- 0201 can have written a pass's row in this same upgrade, and its check still waits.
    set constraints triggers_current_revision_fk immediate;
    alter table triggers drop column system_role, drop column waiting_reason;
    set constraints triggers_current_revision_fk deferred;
  `.execute(database);
}
