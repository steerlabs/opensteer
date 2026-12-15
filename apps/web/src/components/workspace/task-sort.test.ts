import { describe, expect, it } from "vitest";
import type { TaskRow } from "@opensteer/client/host";
import {
  pinnedEndKey,
  pinnedHeadingKey,
  taskHomeSlot,
  taskSlotMove,
  taskSlots,
  taskSlotWords,
  taskSortPlan,
  taskSortRows,
  type TaskSortList,
} from "./task-sort.js";

const row = (threadId: string, done = false) => ({ threadId, done }) as TaskRow;
const listOf = (pinned: string[], open: (string | [string, "done"])[]): TaskSortList => ({
  pinned: pinned.map((id) => row(id)),
  open: open.map((entry) => (Array.isArray(entry) ? row(entry[0], true) : row(entry))),
});
const pick = (list: TaskSortList, key: string) => {
  const found = taskSortPlan.pick(list, key);
  if (!found) throw new Error(`${key} does not lift`);
  return found;
};
/** Every slot's place, as `pinned|open` and the task above it. */
const places = (list: TaskSortList, key: string) =>
  taskSlots(pick(list, key), null).map(
    ({ placement }) => `${placement.pinned ? "pinned" : "open"}:${placement.after ?? "top"}`,
  );

describe("the task list as drag-and-drop sees it", () => {
  it("draws Pinned under its heading with a line under it, or the list alone with nothing pinned", () => {
    expect(taskSortRows(listOf([], ["a", "b"])).map(({ key }) => key)).toEqual(["a", "b"]);
    expect(taskSortRows(listOf(["p"], ["a"])).map(({ key }) => key)).toEqual([
      pinnedHeadingKey,
      "p",
      pinnedEndKey,
      "a",
    ]);
    // With nothing left unpinned, the line still stands: the rest starts below it.
    expect(taskSortRows(listOf(["p", "q"], [])).map(({ key }) => key)).toEqual([
      pinnedHeadingKey,
      "p",
      "q",
      pinnedEndKey,
    ]);
  });

  it("lifts only an open task", () => {
    const list = listOf(["p"], ["a", ["x", "done"]]);
    expect(taskSortPlan.pick(list, "a")).not.toBeNull();
    expect(taskSortPlan.pick(list, "p")).not.toBeNull();
    expect(taskSortPlan.pick(list, "x")).toBeNull();
    expect(taskSortPlan.pick(list, pinnedHeadingKey)).toBeNull();
    expect(taskSortPlan.pick(list, pinnedEndKey)).toBeNull();
    expect(taskSortPlan.pick(list, "missing")).toBeNull();
  });

  it("lands anywhere in Pinned or the rest, never above the Pinned heading", () => {
    const list = listOf(["p", "q"], ["a", "b"]);
    expect(places(list, "a")).toEqual(["pinned:top", "pinned:p", "pinned:q", "open:top", "open:b"]);
    expect(places(list, "p")).toEqual(["pinned:top", "pinned:q", "open:top", "open:a", "open:b"]);
    // Alone in Pinned, it keeps its place between the heading and the line.
    expect(places(listOf(["p"], ["a"]), "p")).toEqual(["pinned:top", "open:top", "open:a"]);
    // With nothing pinned there is no Pinned to drop into: the menu pins.
    expect(places(listOf([], ["a", "b", "c"]), "b")).toEqual(["open:top", "open:a", "open:c"]);
  });

  it("goes below the open task above it, passing over a Done one still listed", () => {
    const list = listOf([], ["a", ["x", "done"], "b", "c"]);
    expect(places(list, "c")).toEqual(["open:top", "open:a", "open:a", "open:b"]);
    const lifted = pick(list, "c");
    const slots = taskSlots(lifted, null);
    // Between a and the Done task, or after it: both are below a.
    expect(taskSlotMove(lifted, slots, 1)).toEqual({
      threadId: "c",
      placement: { pinned: false, after: "a" },
    });
    // Just above its own place, past the Done task alone, it keeps its place.
    const b = pick(list, "b");
    const bSlots = taskSlots(b, null);
    expect(taskHomeSlot(b, bSlots)).toBe(2);
    expect(taskSlotMove(b, bSlots, 1)).toBeNull();
    expect(taskSlotMove(b, bSlots, 2)).toBeNull();
    expect(taskSlotMove(b, bSlots, 0)).toEqual({
      threadId: "b",
      placement: { pinned: false, after: null },
    });
  });

  it("pins a task dropped in Pinned and unpins one dropped below the line", () => {
    const list = listOf(["p", "q"], ["a", "b"]);
    const a = pick(list, "a");
    const aSlots = taskSlots(a, null);
    expect(taskSlotMove(a, aSlots, 2)).toEqual({
      threadId: "a",
      placement: { pinned: true, after: "q" },
    });
    const p = pick(list, "p");
    const pSlots = taskSlots(p, null);
    expect(taskSlotMove(p, pSlots, 2)).toEqual({
      threadId: "p",
      placement: { pinned: false, after: null },
    });
    expect(taskSlotMove(p, pSlots, taskHomeSlot(p, pSlots))).toBeNull();
  });

  it("says where each place is in its section, counting the task that moves", () => {
    const list = listOf(["p", "q"], ["a", "b", "c"]);
    expect(taskSlots(pick(list, "b"), null).map(taskSlotWords)).toEqual([
      "In Pinned, 1 of 3",
      "In Pinned, 2 of 3",
      "In Pinned, 3 of 3",
      "In Recent, 1 of 3",
      "In Recent, 2 of 3",
      "In Recent, 3 of 3",
    ]);
  });

  it("stands each place where the lifted row's centre sits once the rows close up", () => {
    // heading 20 tall, then rows 30 tall with a 2px gap; the line under Pinned is 10 tall.
    const list = listOf(["p"], ["a", "b"]);
    const lifted = pick(list, "b");
    const tops = [0, 22, 54, 66, 98];
    const heights = [20, 30, 10, 30, 30];
    const slots = taskSlots(lifted, {
      boxes: tops.map((top, index) => ({ top, height: heights[index]! })),
      rowGap: 2,
    });
    expect(slots.map(({ gap, y }) => [gap, y])).toEqual([
      [1, 22 + 15],
      [2, 54 + 15],
      [3, 66 + 15],
      [4, 66 + 30 + 2 + 15],
    ]);
  });
});
