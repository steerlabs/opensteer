import type { TaskRow } from "@opensteer/client/host";
import { describe, expect, it } from "vitest";
import {
  arrangeable,
  arrangeLines,
  dropPlacement,
  gapTop,
  nearestGap,
  placementWords,
  restOf,
  topsOf,
  topsWith,
  type ArrangeLayout,
} from "./task-arrangement.js";

const row = (threadId: string, extra: Partial<TaskRow> = {}) =>
  ({ threadId, title: threadId, groupId: null, pinned: false, done: false, ...extra }) as TaskRow;

const recent = { pinned: false, groupId: null };
const list = {
  groups: [],
  pinned: [row("p1", { pinned: true }), row("p2", { pinned: true })],
  open: [row("a"), row("held", { done: true }), row("b"), row("c")],
};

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
    expect(lines.filter((line) => line.pinned).map((line) => line.key)).toEqual([
      "arrange:pinned",
      "p1",
      "p2",
    ]);
  });

  it("keeps Pinned's heading with nothing pinned, so a task can be dragged into it", () => {
    const lines = arrangeLines({ groups: [], pinned: [], open: [row("a")] });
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

  it("keeps grouped tasks together and keeps their group when pinned", () => {
    const sales = [row("s1", { groupId: "sales" }), row("s2", { groupId: "sales" })];
    const grouped = arrangeable({
      pinned: [row("p", { groupId: "sales", pinned: true })],
      open: [row("r"), ...sales],
      groups: [{ id: "sales", name: "Sales", rows: sales }],
    });
    const lines = arrangeLines(grouped);
    expect(dropPlacement(lines, "s1", "s2")).toEqual({
      pinned: false,
      groupId: "sales",
      after: "s2",
    });
    expect(dropPlacement(lines, "s1", "p")).toEqual({ pinned: true, after: "p" });
    expect(dropPlacement(lines, "p", "r")).toEqual({ ...recent, after: "r" });
    expect(dropPlacement(lines, "r", "s1")).toEqual({
      pinned: false,
      groupId: "sales",
      after: "s1",
    });
    expect(placementWords(grouped, "p", { pinned: false, after: null })).toBe("In Sales, 1 of 3");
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
});
