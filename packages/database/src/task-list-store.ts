import type { ProviderSessionId, RunId, ThreadId } from "@opensteer/core";
import { nextTaskList, type HeldTaskListStep, type TaskList } from "@opensteer/protocol";
import type { Transaction } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
import { publishThreadSummary } from "./thread-status.js";

/** A task's to-do list, and the engine session whose step numbers it uses. */
export interface HeldTaskList {
  readonly sessionId: ProviderSessionId | null;
  readonly steps: readonly HeldTaskListStep[];
}

/** Brings the task's list up to date with a planning call its agent just finished. */
export async function recordTaskList(
  transaction: Transaction<DatabaseSchema>,
  call: { readonly id: string; readonly runId: RunId; readonly threadId: ThreadId },
): Promise<void> {
  const row = await transaction
    .selectFrom("toolCalls")
    .innerJoin("runs", "runs.id", "toolCalls.runId")
    .innerJoin("threads", "threads.id", "toolCalls.threadId")
    .select([
      "toolCalls.tool",
      "toolCalls.arguments",
      "toolCalls.output",
      "runs.providerSessionId",
      "threads.taskList",
    ])
    .where("toolCalls.id", "=", call.id)
    .executeTakeFirst();
  if (!row?.tool) return;
  const held = row.taskList?.sessionId === row.providerSessionId ? row.taskList.steps : [];
  const steps = nextTaskList(held, {
    tool: row.tool,
    arguments: row.arguments,
    output: row.output?.text ?? "",
  });
  if (steps === null) return;
  await transaction
    .updateTable("threads")
    .set({
      taskList: steps.length
        ? jsonValue<HeldTaskList>({ sessionId: row.providerSessionId, steps })
        : null,
    })
    .where("id", "=", call.threadId)
    .execute();
  await publishThreadSummary(transaction, call.threadId);
}

/**
 * The list as a reader sees it. An agent that stopped leaves its current step marked, so once
 * nothing runs that step is one still to do.
 */
export function shownTaskList(
  held: HeldTaskList | null,
  working: boolean,
): { readonly taskList?: TaskList } {
  if (!held?.steps.length) return {};
  return {
    taskList: {
      steps: held.steps.map(({ status, text }) => ({
        text,
        status: status === "running" && !working ? "pending" : status,
      })),
    },
  };
}
