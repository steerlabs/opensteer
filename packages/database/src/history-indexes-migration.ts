import { sql, type Kysely } from "kysely";

export const historyIndexesMigrationName = "0264_history_indexes";

/**
 * What a Run writes costs the same however long the person's history is.
 *
 * The index of a task's items named `view` in its condition, and PostgreSQL may leave the indexes of
 * a row alone only when an update changes no column any of them names. So each step of a tool, which
 * changes its card's view, wrote the card into every index again. The condition now holds a few
 * cards more, the approvals of other kinds inside a subagent, and the read still leaves them out.
 */
export async function applyHistoryIndexes(database: Kysely<unknown>): Promise<void> {
  await sql`
    create index transcript_task_items on transcript_items (thread_id, position desc, id desc)
      where visible and (node_id is null or kind = 'request');
    drop index if exists transcript_task;
    -- Room on a card's page for the card as it stands after its next step.
    alter table transcript_items set (fillfactor = 80);
    create index thread_inputs_task on thread_inputs (thread_id, state);
  `.execute(database);
}

export const retainedHistoryIndexesMigrationName = "0271_retained_history_indexes";

/**
 * The ordered task index from 0264 covers every visible root item, including the same
 * thread, position and id keys. Keep just that one. An automation needs to check only the
 * outputs it still holds when deciding which can be pruned after each completion.
 */
export async function applyRetainedHistoryIndexes(database: Kysely<unknown>): Promise<void> {
  await sql`
    drop index if exists transcript_root;
    create index trigger_occurrences_unpruned on trigger_occurrences (trigger_id, id)
      where output_pruned_at is null;
  `.execute(database);
}
