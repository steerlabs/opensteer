import { taskOrderKeyAtSql } from "@opensteer/core";
import { sql, type Kysely } from "kysely";

export const taskGroupOrderMigrationName = "0220_task_group_order";

/**
 * A group stands in its person's list as a task does, at an order key, so it can go between any
 * two tasks. Groups were last until now, in their own order: each keeps that place, at the key of
 * a list's top in the first minutes of 1970, below every task, until its person moves it. Every
 * client's sync starts over, as the groups it holds carry no place.
 *
 * A group an older release makes takes the top's key as of its write. Its `position` is that
 * release's alone: nothing reads it any more, and a later contract migration can drop it.
 */
export async function applyTaskGroupOrder(database: Kysely<unknown>): Promise<void> {
  const last = taskOrderKeyAtSql(
    "timestamptz 'epoch' + (1000 - placed.place) * interval '1 second'",
  );
  await sql
    .raw(
      `
alter table task_groups add column order_key text collate "C" not null
  default ${taskOrderKeyAtSql("now()")};
update task_groups set order_key = ${last}
  from (select id, row_number() over (partition by owner_id order by position, id) as place
    from task_groups) placed
  where placed.id = task_groups.id;
alter table task_groups add constraint task_groups_order_key_check
  check (order_key ~ '^[0-9a-f]{0,63}[1-9a-f]$');
alter table task_groups alter column position drop not null;
update client_sync_state set epoch = gen_random_uuid();
`,
    )
    .execute(database);
}
