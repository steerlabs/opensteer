import { idleTaskWork, taskWorkOutstanding } from "@opensteer/core";
import type { ThreadSummary } from "./client.js";

export const backgroundWorkLabel = "Working in the background";

export interface TaskWorkView {
  readonly outstanding: boolean;
  readonly tone: "working" | "idle";
  /** Work that needs its own status line alongside the usual Run or request state. */
  readonly line: string | null;
  readonly badge: number;
  readonly stoppable: boolean;
}

export function taskWorkView(thread: Pick<ThreadSummary, "work">): TaskWorkView {
  const { work } = thread;
  const { phase, subagents, commands, tasks } = work;
  const outstanding = taskWorkOutstanding(work);
  const badge = subagents + tasks.working;
  const parts: string[] = [];
  if (phase === "background") parts.push(backgroundWorkLabel);
  if (phase === "stopping") parts.push("Stopping");
  if (subagents > 0) parts.push(countLabel(subagents, "subagent"));
  if (tasks.working > 0) parts.push(`Waiting on ${countLabel(tasks.working, "task")}`);
  if (tasks.needsYou > 0)
    parts.push(
      `${countLabel(tasks.needsYou, "task")} ${tasks.needsYou === 1 ? "needs" : "need"} you`,
    );
  if (tasks.stalled > 0) parts.push(`${countLabel(tasks.stalled, "task")} stopped`);
  if (commands > 0) parts.push(`${countLabel(commands, "command")} running`);
  // Only live work spins: commands nobody awaits and stopped child tasks are said, not worked.
  const live = (phase !== "none" && phase !== "commands") || badge > 0 || tasks.needsYou > 0;
  return {
    outstanding,
    tone: live ? "working" : "idle",
    line: parts.length > 0 ? parts.join(" · ") : null,
    badge,
    stoppable: phase !== "none" || tasks.working > 0 || tasks.needsYou > 0 || commands > 0,
  };
}

/**
 * What Stop reaches. Child tasks still working (or waiting on the person) make it the whole task, so
 * the Home stops that tree; otherwise the Run under way alone, as before; otherwise the task's own
 * leftover work. `ownRunStoppable` is whether the surface has a Run of this task to stop.
 */
export function taskStopScope(
  thread: Pick<ThreadSummary, "work">,
  ownRunStoppable: boolean,
): "run" | "task" | null {
  const { tasks } = thread.work;
  if (tasks.working + tasks.needsYou > 0) return "task";
  if (ownRunStoppable) return "run";
  return taskWorkView(thread).stoppable ? "task" : null;
}

function countLabel(count: number, label: string): string {
  return `${count} ${label}${count === 1 ? "" : "s"}`;
}

export function sameTaskWork(left = idleTaskWork, right = idleTaskWork): boolean {
  return (
    left === right ||
    (left.phase === right.phase &&
      left.subagents === right.subagents &&
      left.commands === right.commands &&
      left.tasks.working === right.tasks.working &&
      left.tasks.needsYou === right.tasks.needsYou &&
      left.tasks.stalled === right.tasks.stalled)
  );
}
