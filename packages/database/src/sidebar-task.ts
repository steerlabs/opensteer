import { sql, type RawBuilder } from "kysely";

/**
 * The one rule for which Threads are the person's sidebar tasks: a task placed at the top, with
 * no Thread above it by parent link. A Thread linked under a task is shown inside that task; Voice
 * and background jobs are never tasks. Where a delegated task returns its result is its
 * delegation's business, never its placement's.
 */
export function isSidebarTask(thread: {
  readonly purpose: string;
  readonly parentThreadId: string | null;
}): boolean {
  return thread.purpose === "task" && thread.parentThreadId === null;
}

/**
 * The same rule in SQL, for the `threads` row named `alias`. Spelled with literals, so a query
 * that adds it is still answered by the partial indexes on this predicate.
 */
export function sidebarTaskSql(alias = "threads"): RawBuilder<boolean> {
  return sql<boolean>`(${sql.ref(`${alias}.purpose`)} = 'task' and ${sql.ref(`${alias}.parent_thread_id`)} is null)`;
}
