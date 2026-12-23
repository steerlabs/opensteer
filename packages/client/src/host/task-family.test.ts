import { describe, expect, it } from "vitest";
import { createId, type AssignmentSummary } from "@opensteer/core";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  familyAutomations,
  taskFamily,
  taskFamilyGlance,
  sameTaskFamily,
  sameTaskFamilyGlance,
  sameTaskMark,
} from "./task-family.js";
import { assignmentMark } from "./assignment-presentation.js";

const snapshot = new MockHostClient({ latencyMs: 0 }).getSnapshot();
const seed = Object.values(snapshot.assignments)[0]!;
const parent = seed.parentThreadId;
function assignment(
  day: number,
  status: AssignmentSummary["status"] = "open",
  worker = createId("thread"),
): AssignmentSummary {
  const at = `2026-10-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  return {
    ...seed,
    id: createId("delegation"),
    workerThread: { ...seed.workerThread, id: worker },
    createdAt: at,
    updatedAt: at,
    finishedAt: status === "open" ? null : at,
    status,
  };
}
const live = {
  kind: "schedule" as const,
  paused: false,
  ended: false,
  taskId: null,
};
function reader(assignments: AssignmentSummary[]) {
  return {
    ...snapshot,
    assignments: Object.fromEntries(assignments.map((a) => [a.id, a])),
    threadAutomations: {},
  };
}
describe("task family", () => {
  it("deduplicates reused workers, keeping open work ahead of newer history, otherwise newest", () => {
    const open = assignment(1);
    const old = assignment(2, "completed", open.workerThread.id);
    const newer = assignment(3, "completed", old.workerThread.id);
    expect(
      taskFamily(reader([old, open, newer]), parent).running.map((a) => a.assignmentId),
    ).toEqual([open.id]);
    expect(taskFamily(reader([newer, old]), parent).earlier.map((a) => a.assignmentId)).toEqual([
      newer.id,
    ]);
  });
  it("keeps each parent's Assignment when the same worker serves two parents", () => {
    const first = assignment(1, "completed");
    const second = {
      ...assignment(2, "open", first.workerThread.id),
      parentThreadId: createId("thread"),
    };
    const source = reader([first, second]);
    expect(taskFamily(source, parent).earlier.map((task) => task.assignmentId)).toEqual([first.id]);
    expect(
      taskFamily(source, second.parentThreadId).running.map((task) => task.assignmentId),
    ).toEqual([second.id]);
  });

  it("orders running by handoff, earlier by settlement, and active automations by next fire before paused", () => {
    const a = assignment(1),
      b = assignment(2),
      c = assignment(3, "completed"),
      d = assignment(4, "completed");
    const source = {
      ...reader([d, b, c, a]),
      threadAutomations: {
        [parent]: [
          { ...live, id: "paused", name: "A", paused: true, nextFireAt: null },
          { ...live, id: "later", name: "B", nextFireAt: b.createdAt },
          { ...live, id: "first", name: "C", nextFireAt: a.createdAt },
        ],
      },
    };
    const family = taskFamily(source, parent);
    expect(family.running.map((a) => a.assignmentId)).toEqual([a.id, b.id]);
    expect(family.earlier.map((a) => a.assignmentId)).toEqual([d.id, c.id]);
    expect(family.automations.map((a) => a.id)).toEqual(["first", "later", "paused"]);
    expect(sameTaskFamily(family, taskFamily(source, parent))).toBe(true);
  });
  it("holds automations of tasks linked under it, ended ones apart and counted as earlier", () => {
    const own = createId("thread");
    const ended = createId("thread");
    const automations = familyAutomations(
      [
        {
          anchorThreadId: parent,
          id: "here",
          kind: "schedule",
          name: "Here",
          nextFireAt: null,
          status: "archived",
        },
        {
          anchorThreadId: own,
          id: "monitor",
          kind: "watch",
          name: "Monitor",
          nextFireAt: null,
          status: "active",
        },
        {
          anchorThreadId: ended,
          id: "once",
          kind: "schedule",
          name: "Once",
          nextFireAt: null,
          status: "archived",
        },
      ],
      parent,
    );
    expect(automations).toEqual([
      {
        id: "monitor",
        name: "Monitor",
        kind: "watch",
        paused: false,
        ended: false,
        taskId: own,
        nextFireAt: null,
      },
      {
        id: "once",
        name: "Once",
        kind: "schedule",
        paused: false,
        ended: true,
        taskId: ended,
        nextFireAt: null,
      },
    ]);
    const source = { ...reader([]), threadAutomations: { [parent]: automations } };
    const family = taskFamily(source, parent);
    expect(family.automations.map(({ id }) => id)).toEqual(["monitor"]);
    expect(family.ended.map(({ id }) => id)).toEqual(["once"]);
    expect(taskFamilyGlance(source, parent)).toMatchObject({ automations: 1, earlier: 1 });
    const endedOnly = { ...reader([]), threadAutomations: { [parent]: [automations[1]!] } };
    expect(taskFamilyGlance(endedOnly, parent)).toMatchObject({ automations: 0, earlier: 1 });
  });
  it("rolls a grandchild question up its assignment chain and leaves the marks where they are, capped at three", () => {
    const assignments = [assignment(1), assignment(2), assignment(3), assignment(4)];
    const target = assignments[3]!;
    const question = snapshot.waitingRequests[0]!;
    const source = {
      ...reader(assignments),
      waitingRequests: [
        {
          ...question,
          assignments: [
            {
              id: createId("delegation"),
              parentThreadId: target.workerThread.id,
              workerThread: { id: createId("thread"), title: "Grandchild" },
            },
            { id: target.id, parentThreadId: parent, workerThread: target.workerThread },
          ],
        },
      ],
    };
    expect(
      taskFamily(source, parent).running.find((a) => a.assignmentId === target.id)?.asking,
    ).toBe(true);
    const glance = taskFamilyGlance(source, parent)!;
    expect(glance).toMatchObject({ running: 4, asking: true });
    expect(glance.marks).toHaveLength(3);
    expect(glance.marks[0]).toEqual(taskFamily(source, parent).running[0]!.mark);
    expect(sameTaskFamilyGlance(glance, taskFamilyGlance(source, parent))).toBe(true);
  });
  it("matches marks by their drawn tile, a missing mark only another missing one", () => {
    const mark = assignmentMark(seed, snapshot);
    expect(sameTaskMark(mark, { ...mark })).toBe(true);
    expect(sameTaskMark(mark, { ...mark, color: mark.color === "teal" ? "blue" : "teal" })).toBe(
      false,
    );
    expect(sameTaskMark(null, undefined)).toBe(true);
    expect(sameTaskMark(mark, null)).toBe(false);
  });
  it("ignores self-parent assignments and gives no glance for an empty family", () => {
    expect(taskFamilyGlance(reader([assignment(1, "open", parent)]), parent)).toBeNull();
    expect(taskFamilyGlance(reader([]), parent)).toBeNull();
  });
});
