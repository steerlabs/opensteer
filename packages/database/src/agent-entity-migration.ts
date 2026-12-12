import { sql, type Kysely } from "kysely";

export const agentEntityMigrationName = "0201_agent_entity_contract";

/**
 * A connected agent works as itself: its direct work has no task. Before this, each run of an
 * agent's direct work (a session) was anchored one-to-one to a listed task whose worker was the
 * agent, and its asks, browser uses and plugin runs were the task's. From here:
 *
 * - the connection carries the person's Stop (`stopped_at`), which refuses every call until
 *   Resume;
 * - `agent_work` is one row per connection that ever worked: the generation of its open work and
 *   when it was last active (null: closed, nothing held). `agent:<connection>:<generation>` is the
 *   binding its live resources hang off; Stop, going quiet, narrowing and Disconnect close it;
 * - its operations, Requests, plugin runs and browser uses name the connection, never a task;
 * - a Request or plugin run with no task is the connection's, or the Home's (a plugin schedule's
 *   approval).
 *
 * Nothing runs across the upgrade (a restart already settles handed-off operations as unknown,
 * and unfinished plugin runs as interrupted), so every session ends here: unsent operations are
 * refused and every ask cancelled but the commands the agents proposed, which stay pending, on the
 * connection.
 *
 * The session tasks go. A task the agent started below one moves out to stand on its own. One
 * that something outside the agent's own work names (an automation anchored on it, a Run) stays
 * as a removed task, which every reader already leaves out, so nothing it is named by loses its
 * row. Then the session tables and columns, the
 * worker column and the reserved engine go with them.
 */
export async function applyAgentEntity(database: Kysely<unknown>): Promise<void> {
  await sql`
    alter table agent_connections add column stopped_at timestamptz;

    create table agent_work (
      connection_id text primary key references agent_connections(id) on delete cascade,
      user_id text not null references users(id),
      generation integer not null default 0 check (generation >= 0),
      active_at timestamptz
    );
    create index agent_work_open on agent_work(active_at) where active_at is not null;

    create table agent_device_holds (
      id text primary key,
      connection_id text not null references agent_connections(id) on delete cascade,
      generation integer not null check (generation >= 0),
      device_name text not null,
      home_process_id uuid not null,
      unconfirmed_at timestamptz
    );
    create index agent_device_holds_connection on agent_device_holds(connection_id);

    -- The session tasks and the connection each one worked for: the schedule anchors carry the
    -- connection that enabled them, so origin_connection_id names it for every one.
    create temp table agent_session_task on commit drop as
      select id as thread_id, origin_connection_id as connection_id
      from threads where worker = 'external';
    alter table agent_session_task add primary key (thread_id);

    insert into agent_work (connection_id, user_id, generation, active_at)
      select c.id, c.user_id, 0, null from agent_connections c
      where exists (select 1 from agent_sessions s where s.connection_id = c.id);

    -- Holds the device has not confirmed ended stay for Disconnect to reconcile; the process
    -- that took any other is gone with the upgrade, and the next one marks it unconfirmed.
    insert into agent_device_holds
        (id, connection_id, generation, device_name, home_process_id, unconfirmed_at)
      select h.id, s.connection_id, 0, h.device_name, h.home_process_id, h.unconfirmed_at
      from agent_session_device_holds h join agent_sessions s on s.id = h.session_id;

    -- Every call that never left is refused, a question to the person included: its work closes
    -- with the upgrade, so an answer could never reach the agent. The agent asks again.
    update agent_operations set state = 'refused', outcome = 'refused', completed_at = now(),
        terminal_evidence_at = now(), updated_at = now(),
        decision = jsonb_build_object('by', 'refused', 'reason', 'authority',
          'message', 'Opensteer was updated while this was waiting. Send it again.')
      where state in ('admitted', 'pending', 'approved');
    -- A task's Done no longer ends an agent's work: what it ended reads as the person's Stop.
    update agent_operations set ending = 'stopped' where ending = 'task-done';
    alter table agent_operations
      drop constraint agent_operations_ending_check,
      add constraint agent_operations_ending_check
        check (ending in ('stopped', 'disconnected', 'expired', 'narrowed',
          'tab-closed', 'profile-deleted', 'contact-lost'));
    update agent_connections
      set last_action_uncertain = jsonb_set(last_action_uncertain, '{ending}', '"stopped"')
      where last_action_uncertain->>'ending' = 'task-done';
    update agent_connections set last_action_uncertain = last_action_uncertain - 'taskId'
      where last_action_uncertain->>'taskId' in (select thread_id from agent_session_task);
    alter table agent_operations drop column session_id;
    -- The generation of the agent's work each operation ran in: every earlier one is closed.
    alter table agent_operations
      add column generation integer not null default 0 check (generation >= 0);
    alter table agent_operations alter column generation drop default;
  `.execute(database);

  await sql`
    alter table requests add column originating_connection_id text references agent_connections(id);
    alter table requests alter column originating_thread_id drop not null;
    alter table requests drop constraint requests_origin_check;

    -- A connection's call id is now unique per connection, not per session: an id two of its
    -- sessions both used keeps its words on the latest ask and names its session on the others.
    with moved as (
      select r.id, s.connection_id, r.call_id, s.id as session_id,
        row_number() over (partition by s.connection_id, r.call_id
          order by r.created_at desc, r.id desc) as latest
      from requests r join agent_sessions s on s.id = r.originating_agent_session_id
    )
    update requests r set call_id = 'agent-session:' || moved.session_id || ':' || r.call_id
      from moved where moved.id = r.id and moved.latest > 1;

    -- A Request's task never changes, but here: the task it named was never one.
    alter table requests disable trigger request_task_immutable;
    update requests r set originating_connection_id = s.connection_id,
        originating_agent_session_id = null, originating_thread_id = null
      from agent_sessions s where s.id = r.originating_agent_session_id;
    -- A plugin schedule's approval anchored on a session task is the Home's own, with no task.
    update requests r set originating_thread_id = null
      from agent_session_task f
      where r.originating_thread_id = f.thread_id and r.originating_home_key is not null;
    alter table requests enable trigger request_task_immutable;

    -- An answer still on its way to an agent's ask ends with the session it was sent in. Every
    -- part of one statement reads the same snapshot, so unlinked holds the ids being cleared
    -- (no "returning old.": PostgreSQL 17, which Homes may still run, lacks it).
    with unlinked as (
      select id, response_command_id as command_id from requests
      where originating_connection_id is not null and response_command_id is not null
    ), cleared as (
      update requests r set response_command_id = null from unlinked u where r.id = u.id
    )
    update commands set status = 'failed', updated_at = now(),
        last_error = '{"message":"Opensteer was updated before this response completed"}'
      where id in (select command_id from unlinked) and type = 'request.respond'
        and status in ('pending', 'dispatched', 'unknown');
    -- Nothing an ended session asked can be answered any more but a command its agent proposed:
    -- that waits for the person on the connection. Every other ask closes as an ended session's did.
    update requests r set status = 'cancelled', cancellation_reason = 'authority-revoked',
        resolved_at = now(), resolved_by = null
      where r.originating_connection_id is not null and r.status = 'pending'
        and r.command is null;
    -- A Request with no task is in no transcript.
    delete from transcript_items i using requests r
      where i.request_id = r.id and r.originating_thread_id is null;

    drop index requests_agent_session_call_identity;
    alter table requests drop column originating_agent_session_id;
    alter table requests add constraint requests_origin_check check (
      num_nonnulls(originating_run_id, originating_occurrence_id, originating_watch_activation_id,
        originating_connection_id, originating_home_key) = 1
      and (mode <> 'live' or originating_run_id is not null)
      -- A connection's ask has no task. A Run's, an Occurrence's and a Watch's always has one.
      and (originating_connection_id is null or originating_thread_id is null)
      and (originating_thread_id is not null
        or originating_connection_id is not null or originating_home_key is not null)
    );
    create unique index requests_connection_call_identity on requests(originating_connection_id, call_id)
      where originating_connection_id is not null;
    create index requests_connection_pending on requests(originating_connection_id)
      where originating_connection_id is not null and status = 'pending';
  `.execute(database);

  await sql`
    alter table plugin_executions
      add column originating_connection_id text references agent_connections(id);
    alter table plugin_executions drop constraint plugin_executions_origin_check;
    update plugin_executions p set originating_connection_id = s.connection_id,
        agent_session_id = null, thread_id = null
      from agent_sessions s where s.id = p.agent_session_id;
    -- What else ran in a session task with no Run of its own (a schedule's run, a person's call)
    -- had a task only as an anchor.
    update plugin_executions p set thread_id = null
      from agent_session_task f
      where p.thread_id = f.thread_id
        and p.run_id is null and p.occurrence_id is null and p.watch_activation_id is null;
    alter table plugin_executions drop column agent_session_id;
    alter table plugin_executions add constraint plugin_executions_origin_check check (
      num_nonnulls(run_id, occurrence_id, watch_activation_id, originating_connection_id,
        owner_call_digest, scheduled_run_id) = 1
      and (thread_id is not null or owner_call_digest is not null or scheduled_run_id is not null
        or originating_connection_id is not null)
      and (originating_connection_id is null or thread_id is null)
      and (owner_call_digest is null) = (owner_call_version is null)
    );
    create index plugin_executions_agent_unfinished on plugin_executions(originating_connection_id)
      where originating_connection_id is not null and state in ('running', 'waiting', 'answered');
  `.execute(database);

  await sql`
    alter table browser_session_uses
      add column connection_id text references agent_connections(id) on delete cascade;
    alter table browser_session_uses alter column thread_id drop not null;
    alter table browser_session_uses drop constraint browser_session_uses_identity;
    -- Two sessions of one connection in the same page become one use: the first and the latest.
    with owned as (
      select u.id, f.connection_id, u.session_id, u.run_id, u.tab_id, u.first_used_at,
        u.last_used_at,
        row_number() over (partition by u.session_id, f.connection_id, u.run_id, u.tab_id
          order by u.last_used_at desc, u.id desc) as latest,
        min(u.first_used_at) over (partition by u.session_id, f.connection_id, u.run_id, u.tab_id)
          as first_at
      from browser_session_uses u join agent_session_task f on f.thread_id = u.thread_id
    ), merged as (
      delete from browser_session_uses u using owned
      where owned.id = u.id and owned.latest > 1
    )
    update browser_session_uses u
      set connection_id = owned.connection_id, thread_id = null, first_used_at = owned.first_at
      from owned where owned.id = u.id and owned.latest = 1;
    alter table browser_session_uses add constraint browser_session_uses_owner
      check (num_nonnulls(thread_id, connection_id) = 1);
    alter table browser_session_uses add constraint browser_session_uses_identity
      unique nulls not distinct (session_id, thread_id, connection_id, run_id, tab_id);
    create index browser_session_uses_connection
      on browser_session_uses(connection_id, last_used_at desc)
      where connection_id is not null;

    -- A session's live attachment to a browser ended with it, and nothing detaches a binding of a
    -- kind no Home names any more.
    delete from browser_session_attachments where agent_binding_id like 'session:%';

    -- Who opened a browser and a tab: an agent's session was a task with no Run.
    update browser_sessions b
      set opener = jsonb_build_object('kind', 'agent', 'connectionId', f.connection_id)
      from agent_session_task f
      where b.opener->>'kind' = 'task' and b.opener->>'threadId' = f.thread_id;
    update personal_tabs t
      set opened_by = jsonb_build_object('connectionId', f.connection_id)
      from agent_session_task f
      where t.opened_by->>'taskId' = f.thread_id;
  `.execute(database);

  await sql`
    -- A task the agent started below its session task stands on its own, as one it starts now
    -- does: listed in the sidebar, the root of its own lineage, with everything below it moving
    -- under it. Left below a session task that is removed, it would be listed nowhere.
    with recursive moved as (
      select child.id, child.id as root
      from threads child join agent_session_task f on f.thread_id = child.parent_thread_id
      where not exists (select 1 from agent_session_task s where s.thread_id = child.id)
      union all
      select t.id, moved.root from threads t join moved on t.parent_thread_id = moved.id
    )
    update threads t set lineage_root_thread_id = moved.root,
        parent_thread_id = case when t.id = moved.root then null else t.parent_thread_id end
      from moved where moved.id = t.id;
  `.execute(database);

  await sql`
    -- A session task something else names stays, removed; every other one goes. A key with no
    -- cascade would refuse its delete (a task below it, a delegation, a Request, a plugin run,
    -- an automation or watch anchored on it, a chat, a team ask, the voice task, or a command of
    -- its that an automation's firing names). Runs and messages would go with it, but they are
    -- work that was done there: their task stays for them rather than take them away.
    create temp table agent_session_task_kept on commit drop as
      select f.thread_id from agent_session_task f
      where exists (select 1 from runs where runs.thread_id = f.thread_id)
        or exists (select 1 from messages where messages.thread_id = f.thread_id)
        or exists (select 1 from commands c join trigger_occurrences o on o.command_id = c.id
          where c.thread_id = f.thread_id)
        or exists (select 1 from threads child where child.id <> f.thread_id
          and (child.parent_thread_id = f.thread_id or child.lineage_root_thread_id = f.thread_id))
        or exists (select 1 from delegations where delegations.parent_thread_id = f.thread_id)
        or exists (select 1 from requests where requests.originating_thread_id = f.thread_id)
        or exists (select 1 from plugin_executions p where p.thread_id = f.thread_id)
        or exists (select 1 from triggers where triggers.anchor_thread_id = f.thread_id)
        or exists (select 1 from trigger_watch_activations w where w.anchor_thread_id = f.thread_id)
        or exists (select 1 from bridge_conversations c where c.thread_id = f.thread_id)
        or exists (select 1 from personal_team_requests p where p.local_task_id = f.thread_id)
        or exists (select 1 from personal_settings s where s.voice_thread_id = f.thread_id);
    update threads t set removed_at = coalesce(t.removed_at, now()), status = 'idle'
      from agent_session_task_kept k where k.thread_id = t.id;
    -- An automation anchored on one has no task to run in now: it waits, paused by Opensteer and
    -- saying why, for the person to set it up again in a task. Its watch stops with it.
    update triggers t set status = 'paused',
        next_fire_at = case when t.kind = 'schedule' then null else t.next_fire_at end,
        pause_reason = 'Paused when Opensteer changed how connected agents work: the task it ran in is gone. Set it up again in a task.',
        paused_by = 'system', paused_by_connection_id = null, paused_by_thread_id = null,
        paused_at = now(), updated_at = now()
      from agent_session_task_kept k
      where t.anchor_thread_id = k.thread_id and t.status = 'active';
    update trigger_watch_activations w set desired = 'stopped', lease_expires_at = null,
        observed = case when w.runner_id is null then 'stopped' else w.observed end,
        updated_at = now()
      from triggers t join agent_session_task_kept k on k.thread_id = t.anchor_thread_id
      where w.trigger_id = t.id and w.desired = 'active';

    create temp table agent_session_task_gone on commit drop as
      select thread_id from agent_session_task
      except select thread_id from agent_session_task_kept;
    alter table agent_session_task_gone add primary key (thread_id);

    -- Columns that name a task without a key on it: the task they named is gone.
    update attachments set thread_id = null
      where thread_id in (select thread_id from agent_session_task_gone);
    update computer_app_setup_requests set thread_id = null
      where thread_id in (select thread_id from agent_session_task_gone);
    update plugin_server_attempts set thread_id = null
      where thread_id in (select thread_id from agent_session_task_gone);
    update ui_updates set thread_id = null
      where thread_id in (select thread_id from agent_session_task_gone);
    update triggers set paused_by_thread_id = null
      where paused_by_thread_id in (select thread_id from agent_session_task_gone);
    -- A teammate's ask shown in a task that goes has nowhere to be shown.
    delete from personal_attention
      where kind <> 'request' and thread_id in (select thread_id from agent_session_task_gone);

    -- Its own state goes with it (visits, transcript, provider sessions, tool rows by key); what
    -- only remembered it as a source (an ask's attention, plugins, schedules, workflows,
    -- triggers' authors) keeps its row without it.
    delete from agent_sessions;
    delete from threads where id in (select thread_id from agent_session_task_gone);
    do $$ begin
      if exists (select 1 from threads where worker = 'external' and removed_at is null) then
        raise exception 'A connected agent''s session task is still listed';
      end if;
    end $$;

    delete from harness_instances h where h.driver_kind = 'external-agent'
      and not exists (select 1 from threads t where t.harness_instance_id = h.id)
      and not exists (select 1 from runs r where r.harness_instance_id = h.id)
      and not exists (select 1 from provider_sessions p where p.harness_instance_id = h.id);
    drop index harness_instances_external_agent;

    drop table agent_session_device_holds;
    drop table agent_sessions;
    alter table threads drop constraint threads_external_worker_lineage;
    alter table threads drop column worker;
  `.execute(database);

  await sql`
    -- Needs you lists the pending Requests, each at its own place: the asks closed above leave
    -- it, and a moved one has no task. What the Home counts is read again from the list, as
    -- 0107_needs_you_counts_requests reads it, and every client starts its sync over.
    delete from personal_attention a using requests r
      where a.kind = 'request' and a.request_id = r.id and r.status <> 'pending';
    update personal_attention a set thread_id = r.originating_thread_id
      from requests r
      where a.kind = 'request' and a.request_id = r.id
        and a.thread_id is distinct from r.originating_thread_id;
    update client_sync_state set pending_request_count = listed.count,
        needs_you_count = listed.count, epoch = gen_random_uuid()
      from (select count(*)::integer as count from personal_attention where kind = 'request') listed;
    -- A removed session task is no longer unread, and a task moved out from below one now is.
    -- Spelled as 0198_direct_messages counts it, frozen here.
    update client_sync_state set unread_task_count = (
        select count(*) from threads t
        left join thread_visits v on v.thread_id = t.id and v.user_id = t.created_by
        where t.purpose = 'task' and t.parent_thread_id is null
          and t.status <> 'archived' and t.removed_at is null
          and greatest(t.latest_run_completed_at, t.latest_direct_message_at) is not null
          and (v.last_visited_at is null
            or greatest(t.latest_run_completed_at, t.latest_direct_message_at) > v.last_visited_at));
    update threads t set pending_request_count = (
        select count(*) from requests r
        where r.originating_thread_id = t.id and r.status = 'pending')
      where t.id in (select thread_id from agent_session_task_kept);
  `.execute(database);
}
