import { describe, expect, it } from "vitest";
import { nextTaskList, taskListMaxSteps, type HeldTaskListStep } from "./task-list.js";

const call = (namespace: string, name: string, args: unknown, output = "") => ({
  tool: { name, namespace },
  arguments: args,
  output,
});
const drawn = (steps: readonly HeldTaskListStep[] | null) =>
  steps?.map(({ status, text }) => `${status}: ${text}`);

describe("the agent's to-do list", () => {
  it.each([
    [
      "codex",
      "update_plan",
      {
        plan: [
          { step: "Read", status: "completed" },
          { step: "Write", status: "inProgress" },
          { step: "Test", status: "pending" },
        ],
      },
    ],
    [
      "acp",
      "update_plan",
      {
        plan: [
          { step: "Read", status: "completed" },
          { step: "Write", status: "in_progress" },
          { step: "Test", status: "pending" },
        ],
      },
    ],
    [
      "claude",
      "TodoWrite",
      {
        todos: [
          { content: "Read", status: "completed" },
          { content: "Write", status: "in_progress" },
          { content: "Test", status: "pending" },
        ],
      },
    ],
    [
      "opencode",
      "todowrite",
      {
        todos: [
          { content: "Read", status: "completed" },
          { content: "Write", status: "in_progress" },
          { content: "Test", status: "pending" },
          { content: "Skip", status: "cancelled" },
        ],
      },
    ],
    [
      "cursor",
      "updateTodos",
      {
        todos: [
          { content: "Read", status: "completed" },
          { content: "Write", status: "inProgress" },
          { content: "Test", status: "pending" },
        ],
      },
    ],
  ])("reads the whole list %s/%s states", (namespace, name, args) => {
    expect(
      drawn(nextTaskList([{ text: "Old", status: "running" }], call(namespace, name, args))),
    ).toEqual(["completed: Read", "running: Write", "pending: Test"]);
  });

  it("follows Claude Code's steps one call at a time", () => {
    let held: readonly HeldTaskListStep[] = [];
    const after = (name: string, args: unknown, output = "") => {
      held = nextTaskList(held, call("claude", name, args, output)) ?? held;
      return drawn(held);
    };
    after("TaskCreate", { subject: "Read" }, "Task #1 created successfully: Read");
    after("TaskCreate", { subject: "Write" }, "Task #2 created successfully: Write");
    expect(after("TaskUpdate", { taskId: "1", status: "in_progress" })).toEqual([
      "running: Read",
      "pending: Write",
    ]);
    after("TaskUpdate", { taskId: "1", status: "completed" });
    expect(after("TaskUpdate", { taskId: "2", subject: "Write it up" })).toEqual([
      "completed: Read",
      "pending: Write it up",
    ]);
    // A step of a list the Home never saw, a call that failed, and one that only reads.
    after("TaskUpdate", { taskId: "9", status: "completed" });
    after("TaskCreate", { subject: "Lost" }, "Something went wrong");
    after("TaskList", {}, "#1 [completed] Read");
    expect(drawn(held)).toEqual(["completed: Read", "pending: Write it up"]);
    expect(after("TaskUpdate", { taskId: "2", status: "deleted" })).toEqual(["completed: Read"]);
  });

  it("clears with an empty list and keeps within its bounds", () => {
    expect(
      nextTaskList(
        [{ text: "Old", status: "pending" }],
        call("codex", "update_plan", { plan: [] }),
      ),
    ).toEqual([]);
    const plan = Array.from({ length: 300 }, () => ({
      step: `a\n${"b".repeat(500)}`,
      status: "?",
    }));
    const steps = nextTaskList([], call("codex", "update_plan", { plan }))!;
    expect(steps).toHaveLength(taskListMaxSteps);
    expect(steps[0]!.text).toHaveLength(240);
    expect(steps[0]!.text).toMatch(/^a b+…$/u);
    // Half an emoji can't be stored, and would fail the whole call it came with.
    const emoji = { plan: [{ step: `${"b".repeat(238)}😀x` }] };
    expect(nextTaskList([], call("codex", "update_plan", emoji))![0]!.text).toBe(
      `${"b".repeat(238)}…`,
    );
  });
});
