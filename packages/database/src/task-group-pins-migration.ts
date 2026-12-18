import { sql, type Kysely } from "kysely";

export const taskGroupPinsMigrationName = "0223_task_group_pins";

/**
 * A person pins a group as they pin a task: it stands in Pinned with the tasks it holds, at its
 * key among the tasks pinned there. No group is pinned until its person pins it, and a client
 * reads one that says nothing as not, so no sync starts over.
 */
export async function applyTaskGroupPins(database: Kysely<unknown>): Promise<void> {
  await sql`alter table task_groups add column pinned boolean not null default false`.execute(
    database,
  );
}
