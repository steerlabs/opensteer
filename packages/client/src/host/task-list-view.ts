import type { TaskList, TaskListStep } from "@opensteer/protocol";

/** A to-do list folded to one line: the step under way or next, and how many are done. */
export interface TaskListView {
  readonly done: number;
  readonly total: number;
  /** The step under way, else the first still to do; null once every one is done. */
  readonly current: TaskListStep | null;
  /** The line in words. */
  readonly line: string;
  /** What the folded line is called to a screen reader. */
  readonly name: string;
}

export function taskListView({ steps }: TaskList): TaskListView {
  const done = steps.filter(({ status }) => status === "completed").length;
  const current =
    steps.find(({ status }) => status === "running") ??
    steps.find(({ status }) => status === "pending") ??
    null;
  const line = current?.text ?? "All done";
  return {
    current,
    done,
    line,
    name: `To-do list. ${line}. ${done} of ${steps.length} done`,
    total: steps.length,
  };
}

export const taskStepWords: Readonly<Record<TaskListStep["status"], string>> = {
  completed: "Done",
  pending: "To do",
  running: "Under way",
};
