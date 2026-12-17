import { describe, expect, it } from "vitest";
import type { TaskList, TaskRow } from "@opensteer/client/host";
import {
  pinnedEndKey,
  pinnedHeadingKey,
  taskHomeSlot,
  taskSlotMove,
  taskSlots,
  taskSortPlan,
  taskSortRows,
  type TaskSlot,
  type TaskSortRow,
} from "./task-sort.js";

type Entry = string | [string, "done"];
/** A list of tasks by name, with any groups; a collapsed group is marked `-`. */
const listOf = (
  pinned: string[],
  open: Entry[],
  groups: Record<string, Entry[]> = {},
  openThreadId: string | null = null,
): readonly TaskSortRow[] => {
  const rows = (entries: readonly Entry[], groupId: string | null = null) =>
    entries.map(
      (entry) =>
        ({
          threadId: typeof entry === "string" ? entry : entry[0],
          done: typeof entry !== "string",
          groupId,
        }) as TaskRow,
    );
  const named = Object.entries(groups).map(([name, entries]) => {
    const id = name.replace("-", "");
    return { id, name: id, rows: rows(entries, id) };
  });
  const list: Pick<TaskList, "pinned" | "open" | "groups"> = {
    pinned: rows(pinned),
    open: [...rows(open), ...named.flatMap((group) => group.rows)],
    groups: named,
  };
  const collapsed = new Set(
    Object.keys(groups)
      .filter((name) => name.startsWith("-"))
      .map((name) => name.slice(1)),
  );
  return taskSortRows(list, { collapsed, openThreadId });
};
const keys = (rows: readonly TaskSortRow[]) => rows.map(({ key }) => key);
const pick = (list: readonly TaskSortRow[], key: string) => {
  const found = taskSortPlan.pick(list, key);
  if (!found) throw new Error(`${key} does not lift`);
  return found;
};
/** A slot's place: `pinned`, `recent` or its group, and the task above it; a heading as `>group`. */
const place = ({ onto, to }: TaskSlot) => {
  if (to.kind === "group") return `after:${to.after ?? "none"}`;
  const { after, groupId, pinned } = to.placement;
  return onto === null
    ? `${pinned ? "pinned" : (groupId ?? "recent")}:${after ?? "top"}`
    : `>${onto}`;
};
const places = (list: readonly TaskSortRow[], key: string) =>
  taskSlots(pick(list, key), null).map(place);
const words = (list: readonly TaskSortRow[], key: string) =>
  taskSlots(pick(list, key), null).map((slot) => slot.words);

describe("the task list as drag-and-drop sees it", () => {
  it("draws Pinned under its heading with a line under it, or the list alone with nothing pinned", () => {
    expect(keys(listOf([], ["a", "b"]))).toEqual(["a", "b"]);
    expect(keys(listOf(["p"], ["a"]))).toEqual([pinnedHeadingKey, "p", pinnedEndKey, "a"]);
    // With nothing left unpinned, the line still stands: the rest starts below it.
    expect(keys(listOf(["p", "q"], []))).toEqual([pinnedHeadingKey, "p", "q", pinnedEndKey]);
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
    expect(places(list, "a")).toEqual([
      "pinned:top",
      "pinned:p",
      "pinned:q",
      "recent:top",
      "recent:b",
    ]);
    expect(places(list, "p")).toEqual([
      "pinned:top",
      "pinned:q",
      "recent:top",
      "recent:a",
      "recent:b",
    ]);
    // Alone in Pinned, it keeps its place between the heading and the line.
    expect(places(listOf(["p"], ["a"]), "p")).toEqual(["pinned:top", "recent:top", "recent:a"]);
    // With nothing pinned there is no Pinned to drop into: the menu pins.
    expect(places(listOf([], ["a", "b", "c"]), "b")).toEqual([
      "recent:top",
      "recent:a",
      "recent:c",
    ]);
  });

  it("goes below the open task above it, passing over a Done one still listed", () => {
    const list = listOf([], ["a", ["x", "done"], "b", "c"]);
    expect(places(list, "c")).toEqual(["recent:top", "recent:a", "recent:a", "recent:b"]);
    const lifted = pick(list, "c");
    const slots = taskSlots(lifted, null);
    // Between a and the Done task, or after it: both are below a.
    expect(taskSlotMove(lifted, slots, 1)).toEqual({
      kind: "task",
      threadId: "c",
      placement: { pinned: false, groupId: null, after: "a" },
    });
    // Just above its own place, past the Done task alone, it keeps its place.
    const b = pick(list, "b");
    const bSlots = taskSlots(b, null);
    expect(taskHomeSlot(b, bSlots)).toBe(2);
    expect(taskSlotMove(b, bSlots, 1)).toBeNull();
    expect(taskSlotMove(b, bSlots, 2)).toBeNull();
    expect(taskSlotMove(b, bSlots, 0)).toEqual({
      kind: "task",
      threadId: "b",
      placement: { pinned: false, groupId: null, after: null },
    });
  });

  it("pins a task dropped in Pinned and unpins one dropped below the line", () => {
    const list = listOf(["p", "q"], ["a", "b"]);
    const a = pick(list, "a");
    // Nothing is said of its group: unpinned later, it goes back there.
    expect(taskSlotMove(a, taskSlots(a, null), 2)).toEqual({
      kind: "task",
      threadId: "a",
      placement: { pinned: true, after: "q" },
    });
    const p = pick(list, "p");
    const pSlots = taskSlots(p, null);
    expect(taskSlotMove(p, pSlots, 2)).toEqual({
      kind: "task",
      threadId: "p",
      placement: { pinned: false, groupId: null, after: null },
    });
    expect(taskSlotMove(p, pSlots, taskHomeSlot(p, pSlots))).toBeNull();
  });

  it("says where each place is in its section, counting the task that moves", () => {
    expect(words(listOf(["p", "q"], ["a", "b", "c"]), "b")).toEqual([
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
    const tops = [0, 22, 54, 66, 98];
    const heights = [20, 30, 10, 30, 30];
    const slots = taskSlots(pick(list, "b"), {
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

describe("with groups", () => {
  it("draws each group's heading over its tasks, below the tasks in none", () => {
    expect(keys(listOf(["p"], ["a"], { sales: ["s"], hiring: [] }))).toEqual([
      pinnedHeadingKey,
      "p",
      pinnedEndKey,
      "a",
      "sales",
      "s",
      "hiring",
      "hiring:empty",
    ]);
  });

  it("draws a collapsed group as its heading, and under it only the task open on screen", () => {
    const groups = { "-sales": ["s", "t"], "-hiring": [] };
    expect(keys(listOf([], ["a"], groups))).toEqual(["a", "sales", "hiring"]);
    expect(keys(listOf([], ["a"], groups, "t"))).toEqual(["a", "sales", "t", "hiring"]);
  });

  it("lands a task in any group: below its tasks, atop one that shows none", () => {
    const list = listOf([], ["a", "b"], { sales: ["s"], hiring: [], "-done": ["d", "e"] });
    expect(places(list, "a")).toEqual([
      "recent:top",
      "recent:b",
      "sales:top",
      "sales:s",
      "hiring:top",
      ">done",
    ]);
    // Dropped on a collapsed heading, it goes atop that group.
    const a = pick(list, "a");
    expect(taskSlotMove(a, taskSlots(a, null), 5)).toEqual({
      kind: "task",
      threadId: "a",
      placement: { pinned: false, groupId: "done", after: null },
    });
    // And out of a group, into none.
    const s = pick(list, "s");
    expect(taskSlotMove(s, taskSlots(s, null), 2)).toEqual({
      kind: "task",
      threadId: "s",
      placement: { pinned: false, groupId: null, after: "b" },
    });
  });

  it("keeps the last task of a group in its place as it lifts, and the open one of a collapsed group", () => {
    for (const [list, key] of [
      [listOf([], ["a"], { sales: ["s"], hiring: ["h"] }), "s"],
      [listOf([], [], { "-sales": ["s", "t"], hiring: ["h"] }, "t"), "t"],
    ] as const) {
      const lifted = pick(list, key);
      const slots = taskSlots(lifted, null);
      const home = taskHomeSlot(lifted, slots);
      expect(home).toBeGreaterThanOrEqual(0);
      expect(place(slots[home]!)).toBe("sales:top");
      expect(taskSlotMove(lifted, slots, home)).toBeNull();
    }
  });

  it("says which group and where in it, counting what a collapsed one hides", () => {
    const list = listOf([], ["a"], { sales: ["s", "t"], "-hiring": ["h", "i", "j"] }, "i");
    expect(words(list, "a")).toEqual([
      "In Recent, 1 of 1",
      "In sales, 1 of 3",
      "In sales, 2 of 3",
      "In sales, 3 of 3",
      "In hiring, 1 of 4",
      "In hiring, 3 of 4",
    ]);
    expect(words(list, "s")).toEqual([
      "In Recent, 1 of 2",
      "In Recent, 2 of 2",
      "In sales, 1 of 2",
      "In sales, 2 of 2",
      "In hiring, 1 of 4",
      "In hiring, 3 of 4",
    ]);
  });

  it("lifts a whole group, its tasks folded under its heading, to a place among the others", () => {
    const list = listOf(["p"], ["a"], { sales: ["s", "t"], hiring: [], "-ops": ["o"] });
    const lifted = pick(list, "hiring");
    expect(keys(lifted.rows)).toEqual([
      pinnedHeadingKey,
      "p",
      pinnedEndKey,
      "a",
      "sales",
      "s",
      "t",
      "hiring",
      "ops",
    ]);
    const slots = taskSlots(lifted, null);
    expect(slots.map(place)).toEqual(["after:none", "after:sales", "after:ops"]);
    expect(slots.map((slot) => slot.words)).toEqual([
      "Group 1 of 3",
      "Group 2 of 3",
      "Group 3 of 3",
    ]);
    expect(taskHomeSlot(lifted, slots)).toBe(1);
    expect(taskSlotMove(lifted, slots, 1)).toBeNull();
    expect(taskSlotMove(lifted, slots, 0)).toEqual({
      kind: "group",
      groupId: "hiring",
      after: null,
    });
    expect(taskSlotMove(lifted, slots, 2)).toEqual({
      kind: "group",
      groupId: "hiring",
      after: "ops",
    });
    expect(keys(pick(list, "sales").rows)).not.toContain("s");
    // Alone, it has nowhere else to go.
    expect(places(listOf([], ["a"], { sales: ["s"] }), "sales")).toEqual(["after:none"]);
  });

  it("stands a collapsed heading's place on the heading, clear of the gaps beside it", () => {
    // Every row 30 tall with a 2px gap: a, b, [ops], [sales], s.
    const list = listOf([], ["a", "b"], { "-ops": ["o"], sales: ["s"] });
    const geometry = {
      boxes: [0, 32, 64, 96, 128].map((top) => ({ top, height: 30 })),
      rowGap: 2,
    };
    const drawn = (key: string) =>
      taskSlots(pick(list, key), geometry).map((slot) => [place(slot), slot.y]);
    // From above, the gap before the heading stands a whole row over it already.
    expect(drawn("a")).toEqual([
      ["recent:top", 15],
      ["recent:b", 47],
      [">ops", 79],
      ["sales:top", 111],
      ["sales:s", 143],
    ]);
    // From below, it is the gap before the heading that stands out of its way.
    const s = drawn("s");
    expect(s.map(([name]) => name)).toEqual([
      "recent:top",
      "recent:a",
      "recent:b",
      ">ops",
      "sales:top",
    ]);
    const ys = s.map(([, y]) => y as number);
    expect([...ys].sort((left, right) => left - right)).toEqual(ys);
    expect(new Set(ys).size).toBe(ys.length);
  });
});
