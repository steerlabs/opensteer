export const sidebarTaskMigrationName = "0146_sidebar_is_parentless_task_contract";

/**
 * A sidebar task is a task with no parent (`isSidebarTask`), so `threads.listed` goes. A task
 * Voice delegated, or one a delegation promoted, was listed while it kept its delegator as parent:
 * it moves to the top, keeping its lineage and its delegation, which is where its result returns.
 * Every other row already reads the same by the new rule: before this, a Thread was created listed
 * exactly when it was a task with no parent, and only a delegation set `listed` again, to true, on
 * a task. The windows' partial indexes move to the new predicate under their own names, and every
 * client's sync starts over, as cached Threads carry their old parent.
 */
export const SIDEBAR_TASK_SQL = `
update threads set parent_thread_id = null where listed and parent_thread_id is not null;
drop index if exists threads_current_recent;
drop index if exists threads_current_active;
drop index if exists threads_current_done;
create index threads_current_recent on threads(created_by,asked_at desc,id desc)
  where purpose = 'task' and parent_thread_id is null and removed_at is null and done_at is null
    and status not in ('archived','running','waiting');
create index threads_current_active on threads(created_by,asked_at desc,id desc)
  where purpose = 'task' and parent_thread_id is null and removed_at is null and done_at is null
    and status in ('running','waiting');
create index threads_current_done on threads(created_by,done_at desc,id desc)
  where purpose = 'task' and parent_thread_id is null and removed_at is null
    and done_at is not null and status <> 'archived';
alter table threads drop column listed;
update client_sync_state set epoch = gen_random_uuid();
`;
