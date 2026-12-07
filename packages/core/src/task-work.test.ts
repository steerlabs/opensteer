import { describe, expect, it } from "vitest";
import {
  deriveTaskWork,
  idleTaskWork,
  runHoldsCompletion,
  taskWorkIsIdle,
  taskWorkOutstanding,
  type TaskWork,
  type TaskWorkFacts,
} from "./task-work.js";

const running = {
  status: "running",
  phase: "turn",
  holdsCompletion: true,
  stopping: false,
} as const;
const base: TaskWorkFacts = {
  ownRun: null,
  inputQueuePaused: false,
  liveNodes: { subagents: 0, commands: 0 },
  children: [],
};

describe("deriveTaskWork", () => {
  it.each<{
    label: string;
    ownRun: TaskWorkFacts["ownRun"];
    paused?: boolean;
    expected: TaskWork["phase"];
  }>([
    { label: "no own Run", ownRun: null, expected: "none" },
    { label: "queued", ownRun: { ...running, status: "queued" }, expected: "queued" },
    {
      label: "paused queue",
      ownRun: { ...running, status: "queued" },
      paused: true,
      expected: "none",
    },
    { label: "starting", ownRun: { ...running, status: "starting" }, expected: "turn" },
    { label: "turn", ownRun: running, expected: "turn" },
    {
      label: "background with holding work",
      ownRun: { ...running, phase: "background" },
      expected: "background",
    },
    {
      label: "unawaited commands",
      ownRun: { ...running, phase: "background", holdsCompletion: false },
      expected: "commands",
    },
    {
      label: "waiting during background",
      ownRun: { ...running, status: "waiting", phase: "background" },
      expected: "waiting",
    },
    {
      label: "stopping while waiting",
      ownRun: { ...running, status: "waiting", stopping: true },
      expected: "stopping",
    },
  ])("$label", ({ ownRun, paused, expected }) => {
    expect(deriveTaskWork({ ...base, ownRun, inputQueuePaused: paused ?? false }).phase).toBe(
      expected,
    );
  });

  it("counts each live node and classified edge", () => {
    expect(
      deriveTaskWork({
        ...base,
        liveNodes: { subagents: 3, commands: 2 },
        children: ["working", "stalled", "working", "needsYou"],
      }),
    ).toEqual({
      phase: "none",
      subagents: 3,
      commands: 2,
      tasks: { working: 2, needsYou: 1, stalled: 1 },
    });
  });
});

it.each<[Partial<TaskWork>, boolean, boolean]>([
  [{}, false, true],
  [{ phase: "queued" }, true, false],
  [{ commands: 1 }, true, false],
  [{ subagents: 1 }, false, false],
  [{ tasks: { ...idleTaskWork.tasks, working: 1 } }, true, false],
  [{ tasks: { ...idleTaskWork.tasks, needsYou: 1 } }, true, false],
  [{ tasks: { ...idleTaskWork.tasks, stalled: 1 } }, true, false],
])("checks outstanding and idle with %j", (change, outstanding, idle) => {
  const work = { ...idleTaskWork, ...change };
  expect(taskWorkOutstanding(work)).toBe(outstanding);
  expect(taskWorkIsIdle(work)).toBe(idle);
});

it.each<[Parameters<typeof runHoldsCompletion>[0], boolean]>([
  [{ status: "queued", phase: "turn", backgroundHoldsCompletion: false }, true],
  [{ status: "starting", phase: "turn", backgroundHoldsCompletion: true }, true],
  [{ status: "waiting", phase: "background", backgroundHoldsCompletion: true }, true],
  [{ status: "running", phase: "background", backgroundHoldsCompletion: true }, true],
  [{ status: "running", phase: "background", backgroundHoldsCompletion: false }, false],
  [{ status: "completed", phase: "turn", backgroundHoldsCompletion: true }, false],
  [{ status: "failed", phase: "background", backgroundHoldsCompletion: true }, false],
  [{ status: "interrupted", phase: "background", backgroundHoldsCompletion: false }, false],
])("checks whether %j holds completion", (run, holds) => {
  expect(runHoldsCompletion(run)).toBe(holds);
});
