import type { TabStripEntry } from "@opensteer/client/host";
import { TabGroupIdSchema, TabIdSchema, type TabGroup } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import {
  cardRows,
  gridCells,
  gridColumns,
  rowOfTab,
  removedCell,
  firstGridRow,
  cardSize,
  gridEdge,
  cardGap,
} from "./tab-grid.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: () => undefined } }));

const id = (name: string) => TabIdSchema.parse(`tab_${name}`);
const group = (n: number, tabs: readonly string[]): TabGroup => ({
  collapsed: false,
  color: "blue",
  groupId: TabGroupIdSchema.parse(`tgp_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`),
  name: `Group ${n}`,
  tabIds: tabs.map(id),
});
const tab = (name: string): TabStripEntry => ({ kind: "tab", tabId: id(name) });
const grouped = (of: TabGroup): TabStripEntry => ({ group: of, kind: "group", tabIds: of.tabIds });
const names = (cells: ReturnType<typeof gridCells>) =>
  cells.map((cell) => (cell.kind === "group" ? `[${cell.group.name}]` : cell.tabId));

describe("how many cards a grid shows across", () => {
  it("is two on every phone, however narrow", () => {
    for (const width of [320, 375, 402, 440]) expect(gridColumns(width)).toBe(2);
  });

  it("grows by a card for each card's width a wider window adds", () => {
    expect(gridColumns(560)).toBe(3);
    expect(gridColumns(744)).toBe(4);
    expect(gridColumns(1024)).toBe(5);
  });
});

describe("the grid's cards", () => {
  const work = group(1, ["b", "c", "d"]);
  const strip = [tab("a"), grouped(work), tab("e")];

  it("draws a group as one card in its place among the tabs, never a divider", () => {
    expect(names(gridCells(strip, null, null))).toEqual([id("a"), "[Group 1]", id("e")]);
  });

  it("opens onto a group's own tabs alone, in their order", () => {
    expect(names(gridCells(strip, null, work.groupId))).toEqual([id("b"), id("c"), id("d")]);
  });

  it("shows each tab a narrowing keeps as its own card, wherever it is grouped", () => {
    expect(names(gridCells(strip, new Set([id("c"), id("e")]), null))).toEqual([id("c"), id("e")]);
  });

  it("leaves out a group the Host has emptied", () => {
    expect(names(gridCells([grouped(group(2, [])), tab("a")], null, null))).toEqual([id("a")]);
  });
});

describe("the grid's rows", () => {
  it("fills each row in order and leaves the last one short", () => {
    const rows = cardRows(gridCells(["a", "b", "c", "d", "e"].map(tab), null, null), 2);
    expect(rows.map((row) => names(row.cells))).toEqual([
      [id("a"), id("b")],
      [id("c"), id("d")],
      [id("e")],
    ]);
  });

  it("names a row by its first card, so the rows before a change keep their place", () => {
    const before = cardRows(gridCells(["a", "b", "c"].map(tab), null, null), 2);
    const after = cardRows(gridCells(["a", "b", "c", "d"].map(tab), null, null), 2);
    expect(after.map((row) => row.key)).toEqual(before.map((row) => row.key));
  });

  it("finds the row a tab is in, as itself or inside its group's card", () => {
    const work = group(3, ["x", "y"]);
    const rows = cardRows(gridCells([tab("a"), tab("b"), grouped(work)], null, null), 2);
    expect(rowOfTab(rows, id("b"))).toBe(0);
    expect(rowOfTab(rows, id("y"))).toBe(1);
    expect(rowOfTab(rows, id("missing"))).toBe(-1);
  });
});

describe("grid placement", () => {
  it("opens near the active row without mounting the start of a large strip", () => {
    expect(firstGridRow(60, -1, 4)).toBe(56);
    expect(firstGridRow(60, 25, 4)).toBe(23);
    expect(firstGridRow(60, 0, 4)).toBe(0);
    expect(firstGridRow(1, 0, 4)).toBe(0);
  });
  it("slides only the neighbours of a single removed cell", () => {
    const cells = (keys: string) => gridCells([...keys].map(tab), null, null);
    for (const index of [0, 1, 2, 3]) {
      expect(removedCell(cells("abcd"), cells("abcd".replace("abcd"[index]!, "")))).toBe(index);
    }
    for (const keys of ["abcde", "a", "abcx", "bac", "acdX", "xyz"])
      expect(removedCell(cells("abcd"), cells(keys))).toBe(-1);
  });
  it("uses the entire available width beside rails without crossing either gutter", () => {
    for (const width of [280, 320, 382, 390, 424, 508, 595, 744, 1024, 1366]) {
      const columns = gridColumns(width);
      const card = cardSize(width, columns);
      const used = card.width * columns + cardGap * (columns - 1) + gridEdge * 2;
      expect(used).toBeLessThanOrEqual(width);
      expect(width - used).toBeLessThan(columns);
    }
  });
});
