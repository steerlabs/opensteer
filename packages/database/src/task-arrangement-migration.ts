import { taskOrderKeyAtSql } from "@opensteer/core";
import { sql, type Kysely } from "kysely";

export const taskArrangementMigrationName = "0209_task_arrangement";

/**
 * A person arranges their own tasks: each stands where they put it, Pinned above the rest. Every
 * Thread takes the key of the top as of when it was last asked for work, so the list opens in the
 * order it showed, newest asked first; from now on a task takes the top's key when it is made or
 * reopened, and moves only when its person places it. A row an older release writes takes the
 * top's key as of its write.
 *
 * The open list's partial index orders tasks exactly as clients draw them, and replaces the
 * settled window's: that window pages in this order, and a placement reads its neighbours from
 * it. Every client's sync starts over, as the task rows it holds carry no place.
 */
export async function applyTaskArrangement(database: Kysely<unknown>): Promise<void> {
  await sql
    .raw(
      `
alter table threads add column pinned boolean not null default false;
alter table threads add column order_key text collate "C" not null
  default ${taskOrderKeyAtSql("now()")};
update threads set order_key = ${taskOrderKeyAtSql("asked_at")};
alter table threads add constraint threads_order_key_check
  check (order_key ~ '^[0-9a-f]{0,63}[1-9a-f]$');
drop index if exists threads_current_recent;
create index threads_current_open on threads(created_by, pinned desc, order_key, id)
  where purpose = 'task' and parent_thread_id is null and removed_at is null and done_at is null
    and status <> 'archived';
update client_sync_state set epoch = gen_random_uuid();
`,
    )
    .execute(database);
}
