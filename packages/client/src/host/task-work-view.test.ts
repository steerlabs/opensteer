import { idleTaskWork, type TaskWork } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import type { ThreadSummary } from "./client.js";
import { taskStopScope, taskWorkView } from "./task-work-view.js";

const cases: ReadonlyArray<
  [
    Partial<Omit<TaskWork, "tasks">> & { tasks?: Partial<TaskWork["tasks"]> },
    string | null,
    string,
    number,
    boolean,
    boolean,
  ]
> = [
  [{}, null, "idle", 0, false, false],
  [{ phase: "queued" }, null, "working", 0, true, true],
  [{ phase: "turn" }, null, "working", 0, true, true],
  [{ phase: "turn", subagents: 1 }, "1 subagent", "working", 1, true, true],
  [{ phase: "background" }, "Working in the background", "working", 0, true, true],
  [
    { phase: "background", subagents: 2 },
    "Working in the background · 2 subagents",
    "working",
    2,
    true,
    true,
  ],
  [
    { phase: "background", commands: 1 },
    "Working in the background · 1 command running",
    "working",
    0,
    true,
    true,
  ],
  [{ phase: "commands", commands: 1 }, "1 command running", "idle", 0, true, true],
  [{ commands: 2 }, "2 commands running", "idle", 0, true, true],
  [{ phase: "waiting" }, null, "working", 0, true, true],
  [{ phase: "stopping" }, "Stopping", "working", 0, true, true],
  [{ tasks: { working: 1 } }, "Waiting on 1 task", "working", 1, true, true],
  [{ tasks: { working: 2 } }, "Waiting on 2 tasks", "working", 2, true, true],
  [{ tasks: { needsYou: 1 } }, "1 task needs you", "working", 0, true, true],
  [{ tasks: { needsYou: 2 } }, "2 tasks need you", "working", 0, true, true],
  [{ tasks: { stalled: 1 } }, "1 task stopped", "idle", 0, false, true],
  [{ tasks: { stalled: 2 } }, "2 tasks stopped", "idle", 0, false, true],
  [
    { phase: "background", subagents: 1, tasks: { working: 2, needsYou: 1, stalled: 1 } },
    "Working in the background · 1 subagent · Waiting on 2 tasks · 1 task needs you · 1 task stopped",
    "working",
    3,
    true,
    true,
  ],
  [
    { phase: "commands", commands: 1, tasks: { working: 1 } },
    "Waiting on 1 task · 1 command running",
    "working",
    1,
    true,
    true,
  ],
];

it.each(cases)("projects %j", ({ tasks, ...work }, line, tone, badge, stoppable, outstanding) => {
  expect(
    taskWorkView({
      work: { ...idleTaskWork, ...work, tasks: { ...idleTaskWork.tasks, ...tasks } },
    }),
  ).toEqual({ line, tone, badge, stoppable, outstanding });
});

describe("taskStopScope", () => {
  const work = (
    tasks: Partial<TaskWork["tasks"]>,
    phase: TaskWork["phase"] = "none",
  ): Pick<ThreadSummary, "work"> => ({
    work: { ...idleTaskWork, phase, tasks: { ...idleTaskWork.tasks, ...tasks } },
  });

  it("stops the whole tree while a child task still works or waits on the person", () => {
    expect(taskStopScope(work({ working: 1 }), true)).toBe("task");
    expect(taskStopScope(work({ needsYou: 1 }), false)).toBe("task");
  });

  it("stops only the Run under way when no child task works", () => {
    expect(taskStopScope(work({ stalled: 2 }, "turn"), true)).toBe("run");
  });

  it("stops the task's leftover work without a Run to stop, and nothing when idle", () => {
    expect(taskStopScope(work({}, "commands"), false)).toBe("task");
    expect(taskStopScope(work({ stalled: 1 }), false)).toBeNull();
  });
});
