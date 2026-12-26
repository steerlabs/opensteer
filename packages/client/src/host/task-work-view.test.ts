import { idleTaskWork, type TaskWork } from "@opensteer/core";
import { expect, it } from "vitest";
import { taskWorkView } from "./task-work-view.js";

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
  [{ tasks: { needsYou: 1 } }, "1 task asking", "working", 0, true, true],
  [{ tasks: { needsYou: 2 } }, "2 tasks asking", "working", 0, true, true],
  [{ tasks: { stalled: 1 } }, "1 task stopped", "idle", 0, false, true],
  [{ tasks: { stalled: 2 } }, "2 tasks stopped", "idle", 0, false, true],
  [
    { phase: "background", subagents: 1, tasks: { working: 2, needsYou: 1, stalled: 1 } },
    "Working in the background · 1 subagent · Waiting on 2 tasks · 1 task asking · 1 task stopped",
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

it("keeps other work when the conversation already shows its helpers", () => {
  const work = { ...idleTaskWork, subagents: 30 };
  expect(taskWorkView({ work }, { subagentsShown: true }).line).toBeNull();
  expect(taskWorkView({ work: { ...work, commands: 1 } }, { subagentsShown: true }).line).toBe(
    "1 command running",
  );
});

it.each(cases)("projects %j", ({ tasks, ...work }, line, tone, badge, stoppable, outstanding) => {
  expect(
    taskWorkView({
      work: { ...idleTaskWork, ...work, tasks: { ...idleTaskWork.tasks, ...tasks } },
    }),
  ).toEqual({ line, tone, badge, stoppable, outstanding });
});
