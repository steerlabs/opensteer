export const taskWorkMigrationName = "0151_task_work_awaited_commands_and_outstanding_edges";

/**
 * A background command holds its task's completion only while the agent awaits it, and a Run in
 * the background phase records whether what it left running still holds completion. Two partial
 * indexes serve the outstanding delegation edges (open, or settled with a result still owed) that
 * task work, active task windows and the Stop tree walk follow, in both directions.
 */
export const TASK_WORK_SQL = `
alter table execution_nodes add column awaited boolean not null default false;
alter table runs add column background_holds_completion boolean not null default true;
create index delegations_outstanding_parent on delegations(parent_thread_id, child_thread_id)
  where status = 'open' or (status in ('completed','failed') and result_status = 'pending');
create index delegations_outstanding_child on delegations(child_thread_id, parent_thread_id)
  where status = 'open' or (status in ('completed','failed') and result_status = 'pending');
`;
