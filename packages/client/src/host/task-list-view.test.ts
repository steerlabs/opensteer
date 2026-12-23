import type { TaskListStep } from "@opensteer/protocol";
import { expect, it } from "vitest";
import { taskListView } from "./task-list-view.js";

const steps = (...statuses: TaskListStep["status"][]) =>
  statuses.map((status, at) => ({ status, text: `Step ${at + 1}` }));

it("folds to the step under way, else the next one, else says all are done", () => {
  expect(taskListView({ steps: steps("completed", "pending", "running") })).toMatchObject({
    done: 1,
    line: "Step 3",
    name: "To-do list. Step 3. 1 of 3 done",
    total: 3,
  });
  expect(taskListView({ steps: steps("completed", "pending", "pending") }).line).toBe("Step 2");
  expect(taskListView({ steps: steps("completed") })).toMatchObject({
    current: null,
    line: "All done",
  });
});
