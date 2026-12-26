import { surrogateSafeCut, type ToolIdentity } from "@opensteer/core";
import { isRecord } from "@opensteer/shared/isRecord";
import { z } from "zod";

/** The agent's own to-do list for a task: every step, how far each is, in its order. */
export const taskListMaxSteps = 100;
const stepTextMax = 240;
const TaskListStepSchema = z.object({
  text: z.string().min(1).max(stepTextMax),
  status: z.enum(["pending", "running", "completed"]).catch("pending"),
});
export const TaskListSchema = z.object({
  steps: z.array(TaskListStepSchema).min(1).max(taskListMaxSteps),
});
export type TaskList = z.infer<typeof TaskListSchema>;
export type TaskListStep = TaskList["steps"][number];

/** A step as the Home keeps it: Claude Code changes one step at a time, by its number. */
export interface HeldTaskListStep extends TaskListStep {
  readonly id?: string;
}

/**
 * The list after one finished planning call, or null when the call changes nothing in it. Engines
 * restate the whole list, except Claude Code, whose calls add or change one step.
 */
export function nextTaskList(
  held: readonly HeldTaskListStep[],
  call: { readonly tool: ToolIdentity; readonly arguments: unknown; readonly output: string },
): readonly HeldTaskListStep[] | null {
  const args = isRecord(call.arguments) ? call.arguments : {};
  if (call.tool.namespace === "claude" && call.tool.name === "TaskCreate") {
    const id = /^Task #(\S+) created/u.exec(call.output)?.[1];
    const text = stepText(args.subject);
    if (!id || !text) return null;
    return [
      ...held.filter((step) => step.id !== id),
      { id, text, status: "pending" as const },
    ].slice(-taskListMaxSteps);
  }
  if (call.tool.namespace === "claude" && call.tool.name === "TaskUpdate") {
    const at = held.findIndex(({ id }) => id !== undefined && id === args.taskId);
    if (at < 0) return null;
    if (args.status === "deleted") return held.toSpliced(at, 1);
    const step = held[at]!;
    return held.with(at, {
      ...step,
      text: stepText(args.subject) ?? step.text,
      status: args.status === undefined ? step.status : stepStatus(args.status),
    });
  }
  const steps = args.plan ?? args.todos;
  if (!Array.isArray(steps)) return null;
  return steps
    .filter(isRecord)
    .flatMap((step) => {
      const text = stepText(step.step ?? step.content);
      return text && step.status !== "cancelled" ? [{ text, status: stepStatus(step.status) }] : [];
    })
    .slice(0, taskListMaxSteps);
}

function stepStatus(status: unknown): TaskListStep["status"] {
  if (status === "completed") return "completed";
  return status === "in_progress" || status === "inProgress" ? "running" : "pending";
}

function stepText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/gu, " ").trim();
  if (!text) return null;
  if (text.length <= stepTextMax) return text;
  return `${text.slice(0, surrogateSafeCut(text, stepTextMax - 1)).trimEnd()}…`;
}
