import { TabGroupIdSchema, TabIdSchema, type TabGroup } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { cardRows, gridColumns, type GridEntry } from "./tab-grid.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: () => undefined } }));

const id = (name: string) => TabIdSchema.parse(`tab_${name}`);
const group = (n: number, tabs: readonly string[]): TabGroup => ({
  collapsed: false,
  color: "blue",
  groupId: TabGroupIdSchema.parse(`tgp_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`),
  name: `Group ${n}`,
  tabIds: tabs.map(id),
});
const tab = (name: string, of: TabGroup | null = null): GridEntry => ({
  group: of,
  kind: "tab",
  tabId: id(name),
});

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

describe("the grid's rows", () => {
  it("fills each row in the Host's order and leaves the last one short", () => {
    const rows = cardRows(
      ["a", "b", "c", "d", "e"].map((name) => tab(name)),
      2,
    );
    expect(rows.map((row) => (row.kind === "cards" ? row.tabIds : null))).toEqual([
      [id("a"), id("b")],
      [id("c"), id("d")],
      [id("e")],
    ]);
  });

  it("starts a group's tabs on their own row under its head, and the tabs after it on another", () => {
    const work = group(1, ["b", "c", "d"]);
    const rows = cardRows(
      [
        tab("a"),
        { group: work, kind: "group" },
        tab("b", work),
        tab("c", work),
        tab("d", work),
        tab("e"),
      ],
      2,
    );
    expect(
      rows.map((row) => (row.kind === "group" ? row.group.name : row.tabIds.join(","))),
    ).toEqual([id("a"), "Group 1", `${id("b")},${id("c")}`, id("d"), id("e")]);
    expect(rows.flatMap((row) => (row.kind === "cards" ? [row.group?.name ?? null] : []))).toEqual([
      null,
      "Group 1",
      "Group 1",
      null,
    ]);
  });

  it("keeps a collapsed group's head with nothing under it", () => {
    const folded = group(2, ["x"]);
    expect(cardRows([{ group: folded, kind: "group" }, tab("a")], 2)).toHaveLength(2);
  });

  it("names a row by its first tab, so the rows before a change keep their place", () => {
    const before = cardRows(
      ["a", "b", "c"].map((name) => tab(name)),
      2,
    );
    const after = cardRows(
      ["a", "b", "c", "d"].map((name) => tab(name)),
      2,
    );
    expect(after.map((row) => (row.kind === "cards" ? row.key : null))).toEqual(
      before.map((row) => (row.kind === "cards" ? row.key : null)),
    );
  });
});
