import type { TaskListItem, TaskRow } from "@opensteer/client/host";
import { describe, expect, it } from "vitest";
import {
  arrangeable,
  arrangeLayout,
  arrangeLines,
  dropPlacement,
  gapTop,
  groupDrop,
  nearestGap,
  placementWords,
  restOf,
  topsOf,
  topsWith,
  type ArrangeLayout,
  type ArrangeList,
} from "./task-arrangement.js";

const row = (threadId: string, extra: Partial<TaskRow> = {}) =>
  ({ threadId, title: threadId, groupId: null, pinned: false, done: false, ...extra }) as TaskRow;

const recent = { pinned: false, groupId: null };
const task = (entry: TaskRow): TaskListItem => ({ kind: "task", id: entry.threadId, row: entry });
const group = (id: string, name: string, rows: TaskRow[]): TaskListItem => ({
  kind: "group",
  id,
  group: { id, name, rows },
});
/** A list as the client draws it: Pinned, then tasks and groups in one order. */
const listOf = (pinned: TaskRow[], items: TaskListItem[]): ArrangeList => ({
  pinned,
  items,
  open: items.flatMap((item) => (item.kind === "task" ? [item.row] : item.group.rows)),
  groups: items.flatMap((item) => (item.kind === "group" ? [item.group] : [])),
});
const list = listOf(
  [row("p1", { pinned: true }), row("p2", { pinned: true })],
  [row("a"), row("held", { done: true }), row("b"), row("c")].map(task),
);

describe("the arrange sheet's lines", () => {
  it("lists Pinned then Recent, each under its heading, without Done tasks", () => {
    const lines = arrangeLines(arrangeable(list));
    expect(lines.map((line) => line.key)).toEqual([
      "arrange:pinned",
      "p1",
      "p2",
      "arrange:recent",
      "a",
      "b",
      "c",
    ]);
    expect(
      lines.filter((line) => line.kind !== "end" && line.pinned).map((line) => line.key),
    ).toEqual(["arrange:pinned", "p1", "p2"]);
  });

  it("keeps Pinned's heading with nothing pinned, so a task can be dragged into it", () => {
    const lines = arrangeLines(listOf([], [task(row("a"))]));
    expect(lines.map((line) => line.key)).toEqual(["arrange:pinned", "arrange:recent", "a"]);
  });

  it("drops a task below the line above its gap, and nowhere for its own place", () => {
    const lines = arrangeLines(arrangeable(list));
    expect(dropPlacement(lines, "c", "a")).toEqual({ ...recent, after: "a" });
    expect(dropPlacement(lines, "c", "arrange:recent")).toEqual({ ...recent, after: null });
    expect(dropPlacement(lines, "a", "arrange:pinned")).toEqual({ pinned: true, after: null });
    expect(dropPlacement(lines, "a", "p2")).toEqual({ pinned: true, after: "p2" });
    expect(dropPlacement(lines, "p1", "c")).toEqual({ ...recent, after: "c" });
    // Its own place, and lines that are gone, are no move.
    expect(dropPlacement(lines, "b", "a")).toBeNull();
    expect(dropPlacement(lines, "a", "arrange:recent")).toBeNull();
    expect(dropPlacement(lines, "gone", "a")).toBeNull();
    expect(dropPlacement(lines, "a", "gone")).toBeNull();
  });

  it("draws groups among the tasks, each closed by an end that takes no room", () => {
    const sales = [row("s1", { groupId: "sales" }), row("s2", { groupId: "sales" })];
    const grouped = arrangeable(
      listOf(
        [row("p", { groupId: "sales", pinned: true })],
        [task(row("r")), group("sales", "Sales", sales), task(row("x"))],
      ),
    );
    const lines = arrangeLines(grouped);
    expect(lines.map((line) => line.key)).toEqual([
      "arrange:pinned",
      "p",
      "arrange:recent",
      "r",
      "arrange:group:sales",
      "s1",
      "s2",
      "arrange:end:sales",
      "x",
    ]);
    const layout = arrangeLayout(lines, { task: 50, heading: 40 });
    expect(layout.heights).toEqual([40, 50, 40, 50, 50, 50, 50, 0, 50]);
    // Below its heading and its tasks a drop lands in the group; below its end, just after it.
    expect(layout.grouped).toEqual([false, false, false, false, true, true, true, false, false]);
    expect(layout.ends).toEqual([false, false, false, false, false, false, false, true, false]);
    // Without groups, every task is in none.
    expect(arrangeLines(arrangeable(grouped, false)).map((line) => line.key)).toEqual([
      "arrange:pinned",
      "p",
      "arrange:recent",
      "r",
      "s1",
      "s2",
      "x",
    ]);
  });

  it("folds only the lifted group and offers only whole items in Recent as neighbors", () => {
    const lines = arrangeLines(
      listOf(
        [row("p", { pinned: true })],
        [
          task(row("r")),
          group("sales", "Sales", [row("s1"), row("s2")]),
          group("ops", "Ops", [row("o1")]),
          group("empty", "Empty", []),
          task(row("x")),
        ],
      ),
    );
    const layout = arrangeLayout(lines, { task: 50, heading: 40 });
    const from = layout.keys.indexOf("arrange:group:sales");
    const rest = restOf(layout, from, true);
    expect(rest.folded).toBe(100);
    expect(rest.gaps.map((index) => rest.keys[index])).toEqual([
      "arrange:recent",
      "r",
      "arrange:end:ops",
      "arrange:end:empty",
      "x",
    ]);
    expect(rest.keys).not.toContain("s1");
    expect(rest.keys).toContain("o1");
    const home = from - 1;
    expect(rest.keys[nearestGap(rest, 50, -500, home)]).toBe("arrange:recent");
    expect(rest.keys[nearestGap(rest, 50, 1000, home)]).toBe("x");
    for (const gap of rest.gaps) {
      expect(nearestGap(rest, 50, gapTop(rest, gap) + 25, home)).toBe(gap);
    }
    expect(groupDrop(lines, "sales", "arrange:recent")).toBeNull();
    expect(groupDrop(lines, "sales", "arrange:end:empty")).toBe("empty");
    expect(groupDrop(lines, "sales", "x")).toBe("x");
    for (const key of [
      "r",
      "p",
      "arrange:pinned",
      "arrange:group:ops",
      "o1",
      "arrange:end:sales",
      "gone",
    ]) {
      expect(groupDrop(lines, "sales", key)).toBeUndefined();
    }
    expect(groupDrop(lines, "gone", "x")).toBeUndefined();
  });

  it("drops a task into a group, last in it, just after it, and keeps its group when pinned", () => {
    const sales = [row("s1", { groupId: "sales" }), row("s2", { groupId: "sales" })];
    const grouped = arrangeable(
      listOf(
        [row("p", { groupId: "sales", pinned: true })],
        [task(row("r")), group("sales", "Sales", sales), task(row("x"))],
      ),
    );
    const lines = arrangeLines(grouped);
    const sale = (after: string | null) => ({ pinned: false, groupId: "sales", after });
    expect(dropPlacement(lines, "s1", "s2")).toEqual(sale("s2"));
    expect(dropPlacement(lines, "x", "s2")).toEqual(sale("s2"));
    expect(dropPlacement(lines, "r", "arrange:group:sales")).toEqual(sale(null));
    expect(dropPlacement(lines, "s1", "arrange:end:sales")).toEqual({ ...recent, after: "sales" });
    // Already just after it, that is no move.
    expect(dropPlacement(lines, "x", "arrange:end:sales")).toBeNull();
    expect(dropPlacement(lines, "s1", "p")).toEqual({ pinned: true, after: "p" });
    expect(dropPlacement(lines, "p", "r")).toEqual({ ...recent, after: "r" });
    expect(placementWords(grouped, "p", { pinned: false, after: null })).toBe("In Sales, 1 of 3");
    // In Recent a group holds one place, as a task does.
    expect(placementWords(grouped, "x", { ...recent, after: "sales" })).toBe("In Recent, 3 of 3");
    expect(placementWords(grouped, "s1", { ...recent, after: "sales" })).toBe("In Recent, 3 of 4");
  });

  it("says a placement as its section and place, counted from one", () => {
    const open = arrangeable(list);
    expect(placementWords(open, "c", { pinned: true, after: null })).toBe("In Pinned, 1 of 3");
    expect(placementWords(open, "p1", { pinned: true, after: "p2" })).toBe("In Pinned, 2 of 2");
    expect(placementWords(open, "c", { pinned: false, after: "a" })).toBe("In Recent, 2 of 3");
  });
});

describe("the drag's geometry", () => {
  // A heading of 40 and tasks of 50: Pinned, p1, Recent, a, b.
  const layout: ArrangeLayout = {
    keys: ["arrange:pinned", "p1", "arrange:recent", "a", "b"],
    heights: [40, 50, 40, 50, 50],
    grouped: [false, false, false, false, false],
    ends: [false, false, false, false, false],
  };

  it("stands every line on the one above it", () => {
    expect(topsOf(layout)).toEqual({
      "arrange:pinned": 0,
      p1: 40,
      "arrange:recent": 90,
      a: 130,
      b: 180,
    });
  });

  it("closes up the held line's place, and opens the gap it is moved to", () => {
    // Holding `b` (index 4): the rest is unchanged above it.
    const rest = restOf(layout, 4);
    expect(rest.keys).toEqual(["arrange:pinned", "p1", "arrange:recent", "a"]);
    expect(gapTop(rest, 3)).toBe(180);
    // Moved below Pinned's heading, every line from p1 down steps down by its height.
    expect(topsWith(rest, 0, "b", 50)).toEqual({
      "arrange:pinned": 0,
      b: 40,
      p1: 90,
      "arrange:recent": 140,
      a: 180,
    });
  });

  it("takes the nearest gap, and holds the current one against a finger between two", () => {
    const rest = restOf(layout, 4);
    // Home is below `a` (gap 3), whose middle is at 205.
    expect(nearestGap(rest, 50, 205, 3)).toBe(3);
    // Up by most of a row: below Recent's heading (gap 2: middle 155).
    expect(nearestGap(rest, 50, 160, 3)).toBe(2);
    // Midway between gaps 2 and 3 the current one holds, either way.
    expect(nearestGap(rest, 50, 180, 3)).toBe(3);
    expect(nearestGap(rest, 50, 180, 2)).toBe(2);
    // Far above the list: below Pinned's heading, never above it.
    expect(nearestGap(rest, 50, -400, 3)).toBe(0);
  });

  it("parts a group's foot in two: last in it above, just after it below", () => {
    // Recent, a group's heading, its task, its end (no room), then a task after it.
    const foot: ArrangeLayout = {
      keys: ["arrange:recent", "arrange:group:g", "g1", "arrange:end:g", "x"],
      heights: [40, 40, 50, 0, 50],
      grouped: [false, true, true, false, false],
      ends: [false, false, false, true, false],
    };
    // Holding `x`: below g1 and below the end stand in one place.
    const rest = restOf(foot, 4);
    expect([gapTop(rest, 2), gapTop(rest, 3)]).toEqual([130, 130]);
    expect([rest.grouped[2], rest.grouped[3]]).toEqual([true, false]);
    // Its home is just after the group (gap 3), aimed a quarter line low: 130 + 25 + 12.5.
    expect(nearestGap(rest, 50, 167, 3)).toBe(3);
    // A quarter line high is last in the group.
    expect(nearestGap(rest, 50, 141, 3)).toBe(2);
    // Midway, whichever it is in holds.
    expect(nearestGap(rest, 50, 155, 3)).toBe(3);
    expect(nearestGap(rest, 50, 155, 2)).toBe(2);
    // Either way the lines stand alike; only the held line's indent tells them apart.
    const inside = topsWith(rest, 2, "x", 50);
    const after = topsWith(rest, 3, "x", 50);
    expect(inside.x).toBe(after.x);
    expect(inside.g1).toBe(after.g1);
  });
});
