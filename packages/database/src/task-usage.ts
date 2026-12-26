import type { ThreadId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { sidebarTaskSql } from "./sidebar-task.js";

/** How many task and model pairs one read names, the busiest first. */
export const taskUsageRowLimit = 100;

export interface UsageTotals {
  /** Attempts whose engine stated what they consumed; one still working has not yet. */
  readonly turns: number;
  /** Read neither from nor into the prompt cache. */
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  /** The sum over the turns whose engine stated dollars, null when none did. Never an estimate. */
  readonly costUsd: number | null;
}

export interface TaskUsageRow {
  readonly taskId: ThreadId;
  readonly title: string;
  /** The task it is nested under, so the helpers and areas of one task can be added up. */
  readonly parentTaskId: ThreadId | null;
  /**
   * The model the task ran with. An engine states one sum for a turn, so what its own helpers used on
   * another model counts here too.
   */
  readonly modelId: string;
  readonly lastDay: UsageTotals;
  readonly lastWeek: UsageTotals;
}

/**
 * What tasks consumed in the last 24 hours and 7 days, by task and model, as engines stated it:
 * those `opensteer_task_list` names its reader, with `listedOnly` the person's own list alone. The
 * totals are those tasks' too.
 */
export async function readTaskUsage(
  database: Kysely<DatabaseSchema>,
  listedOnly = false,
  now = new Date(),
): Promise<{
  readonly lastDay: UsageTotals;
  readonly lastWeek: UsageTotals;
  readonly tasks: readonly TaskUsageRow[];
  readonly more: boolean;
}> {
  const hour = 60 * 60_000;
  const day = new Date(now.getTime() - 24 * hour);
  const week = new Date(now.getTime() - 7 * 24 * hour);
  const totals = (window: ReturnType<typeof sql<boolean>>) => sql<UsageTotals>`json_build_object(
    'turns', count(*) filter (where ${window}),
    'inputTokens', coalesce(sum(spent.input_tokens) filter (where ${window}), 0),
    'cachedInputTokens', coalesce(sum(spent.cached_input_tokens) filter (where ${window}), 0),
    'cacheWriteTokens', coalesce(sum(spent.cache_write_tokens) filter (where ${window}), 0),
    'outputTokens', coalesce(sum(spent.output_tokens) filter (where ${window}), 0),
    'costUsd', sum(spent.cost_usd) filter (where ${window}))`;
  const lastDay = totals(sql<boolean>`spent.ended_at >= ${day}`);
  const lastWeek = totals(sql<boolean>`true`);
  // One statement, so the totals are those of the rows beside them.
  const { rows } = await sql<TaskUsageRow & { readonly taskId: ThreadId | null }>`
    with spent as (
      select attempt.*, runs.thread_id,
        coalesce(attempt.model_selection->>'modelId', runs.model_selection->>'modelId') as model_id
      from run_attempts attempt join runs on runs.id = attempt.run_id
        join threads on threads.id = runs.thread_id
      where attempt.ended_at >= ${week} and attempt.ended_at <= ${now}
        and attempt.input_tokens is not null and threads.removed_at is null
        and ${listedOnly ? sidebarTaskSql() : sql`true`}
    )
    select threads.id as "taskId", threads.title, threads.parent_thread_id as "parentTaskId",
      spent.model_id as "modelId", ${lastDay} as "lastDay", ${lastWeek} as "lastWeek"
    from spent join threads on threads.id = spent.thread_id
    group by grouping sets
      ((threads.id, threads.title, threads.parent_thread_id, spent.model_id), ())
    order by grouping(threads.id) desc, coalesce(sum(spent.output_tokens), 0) desc, threads.id
    limit ${taskUsageRowLimit + 2}`.execute(database);
  const [whole, ...tasks] = rows;
  return {
    lastDay: whole!.lastDay,
    lastWeek: whole!.lastWeek,
    tasks: tasks.slice(0, taskUsageRowLimit),
    more: tasks.length > taskUsageRowLimit,
  };
}
