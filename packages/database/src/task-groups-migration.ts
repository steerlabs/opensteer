import { sql, type Kysely } from "kysely";

export const taskGroupsMigrationName = "0219_task_groups";

/**
 * A person's named groups of tasks ("Sales"), in the order they arranged them, and the one group
 * each of their sidebar tasks may be in. Deleting a group takes its tasks out of it first
 * (`deleteTaskGroup`), so a group named here always exists. The index finds a group's tasks,
 * for its deletion and for an agent listing them.
 */
export async function applyTaskGroups(database: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
create table task_groups (
  id text primary key,
  owner_id text not null references users(id),
  name text not null check (char_length(name) between 1 and 80 and name = btrim(name)),
  position integer not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index task_groups_name on task_groups(owner_id, lower(name));
alter table threads add column group_id text references task_groups(id);
alter table threads add constraint threads_group_check
  check (group_id is null or (purpose = 'task' and parent_thread_id is null));
create index threads_group on threads(group_id, id) where group_id is not null;
`,
    )
    .execute(database);
}
