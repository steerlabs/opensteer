import { describe, expect, it } from "vitest";
import type { TabId, TabLayout } from "@opensteer/core";
import { tabStrip } from "@opensteer/client/host";
import { drawTabRow, NEW_TAB, settleTabRow, type TabRow } from "./tab-row.js";

/*
 * Ways the strip's row can fail a person: a closed tab vanishes with no fold,
 * or never leaves; a tab that opens gives no sign; the tab New tab opened and
 * New tab itself both stand, or both move.
 */

type Item =
  | string
  | { readonly group: string; readonly tabs: readonly string[]; readonly collapsed?: boolean };
const stripOf = (...items: Item[]) =>
  tabStrip(
    {
      revision: 1,
      items: items.map((item) =>
        typeof item === "string"
          ? { kind: "tab", tabId: item as TabId }
          : {
              kind: "group",
              group: {
                groupId: item.group,
                name: item.group,
                color: "blue",
                collapsed: item.collapsed === true,
                tabIds: item.tabs,
              },
            },
      ),
    } as unknown as TabLayout,
    { has: () => true },
  );
const first = (...items: Item[]) => drawTabRow(null, stripOf(...items), false, null);
const next = (held: TabRow, items: Item[], launcher = false, shown: string | null = null) =>
  drawTabRow(held, stripOf(...items), launcher, shown);

describe("the strip's row", () => {
  it("moves nothing in a strip's first row", () => {
    const row = drawTabRow(null, stripOf("a", { group: "g", tabs: ["b"] }), true, null);
    expect(row.seats).toEqual(["a", "g", "b", NEW_TAB]);
    expect([...row.arriving, ...row.leaving]).toEqual([]);
  });

  it("leads with the pins, one folding away among them still", () => {
    const pins = (...ids: string[]) =>
      tabStrip(
        {
          revision: 1,
          items: [
            ...ids.map((tabId) => ({ kind: "tab", pinned: true, tabId })),
            { kind: "tab", tabId: "a" },
          ],
        } as unknown as TabLayout,
        { has: () => true },
      );
    const row = drawTabRow(null, pins("p", "q"), true, null);
    expect(row.seats).toEqual(["p", "q", "a", NEW_TAB]);
    expect([...row.pins]).toEqual(["p", "q"]);
    const closed = drawTabRow(row, pins("q"), true, null);
    expect(closed.seats).toEqual(["p", "q", "a", NEW_TAB]);
    expect([...closed.pins].toSorted()).toEqual(["p", "q"]);
    expect([...settleTabRow(closed, "p").seats]).toEqual(["q", "a", NEW_TAB]);
  });

  it("unfolds a tab that opens, once", () => {
    const opened = next(first("a", "b"), ["a", "c", "b"]);
    expect(opened.seats).toEqual(["a", "c", "b"]);
    expect([...opened.arriving]).toEqual(["c"]);
    expect([...next(opened, ["a", "c", "b", "d"]).arriving]).toEqual(["d"]);
  });

  it("keeps a closed tab where it stood until it has folded away", () => {
    const closed = next(first("a", "b", "c"), ["a", "c"]);
    expect(closed.seats).toEqual(["a", "b", "c"]);
    expect([...closed.leaving]).toEqual(["b"]);
    // Another change while it folds leaves it in its place.
    const again = next(closed, ["c"]);
    expect(again.seats).toEqual(["a", "b", "c"]);
    expect([...again.leaving].sort()).toEqual(["a", "b"]);
    const settled = settleTabRow(again, "b");
    expect(settled.seats).toEqual(["a", "c"]);
    expect([...settled.leaving]).toEqual(["a"]);
  });

  it("keeps a tab that came back while it folded", () => {
    const back = next(next(first("a", "b"), ["a"]), ["a", "b"]);
    expect([...back.leaving]).toEqual([]);
    expect(settleTabRow(back, "b")).toBe(back);
  });

  it("seats a group's tabs after its chip, in one line with the rest", () => {
    const row = first("a", { group: "g", tabs: ["b", "c"] }, "d");
    expect(row.seats).toEqual(["a", "g", "b", "c", "d"]);
    expect([...row.chips]).toEqual(["g"]);
    // A tab put into the group keeps its seat's element: it neither folds nor unfolds.
    const grouped = next(row, ["a", { group: "g", tabs: ["b", "c", "d"] }]);
    expect(grouped.seats).toEqual(["a", "g", "b", "c", "d"]);
    expect([...grouped.arriving, ...grouped.leaving]).toEqual([]);
  });

  it("folds a group's closed tab where it stood, and drops a chip with no tabs at once", () => {
    const closed = next(first("a", { group: "g", tabs: ["b", "c"] }), [
      "a",
      { group: "g", tabs: ["c"] },
    ]);
    expect(closed.seats).toEqual(["a", "g", "b", "c"]);
    expect([...closed.leaving]).toEqual(["b"]);
    const emptied = next(closed, ["a"]);
    expect(emptied.seats).toEqual(["a", "b", "c"]);
    expect([...emptied.leaving].sort()).toEqual(["b", "c"]);
  });

  it("folds a group's tabs away when it is put away, and unfolds them when it opens", () => {
    const open = first({ group: "g", tabs: ["b", "c"] }, "d");
    const collapsed = next(open, [{ group: "g", tabs: ["b", "c"], collapsed: true }, "d"]);
    expect(collapsed.seats).toEqual(["g", "b", "c", "d"]);
    expect([...collapsed.leaving]).toEqual(["b", "c"]);
    const put = settleTabRow(settleTabRow(collapsed, "b"), "c");
    expect(put.seats).toEqual(["g", "d"]);
    const expanded = next(put, [{ group: "g", tabs: ["b", "c"] }, "d"]);
    expect(expanded.seats).toEqual(["g", "b", "c", "d"]);
    expect([...expanded.arriving]).toEqual(["b", "c"]);
  });

  it("unfolds New tab at the row's end and folds it away when it is closed", () => {
    const opened = next(first("a"), ["a"], true);
    expect(opened.seats).toEqual(["a", NEW_TAB]);
    expect([...opened.arriving]).toEqual([NEW_TAB]);
    const closed = next(opened, ["a"], false, "a");
    expect(closed.seats).toEqual(["a", NEW_TAB]);
    expect([...closed.leaving]).toEqual([NEW_TAB]);
    expect(settleTabRow(closed, NEW_TAB).seats).toEqual(["a"]);
  });

  it("seats the tab New tab opened in New tab's place: neither moves", () => {
    const standing = next(first("a"), ["a"], true);
    const handed = next(standing, ["a", "b"], false, "b");
    expect(handed.seats).toEqual(["a", "b"]);
    expect([...handed.arriving, ...handed.leaving]).toEqual([]);
  });

  it("unfolds a tab an agent opens while New tab stands, and closes New tab when it is left", () => {
    const standing = next(first("a"), ["a"], true);
    const background = next(standing, ["a", "b"], true);
    expect(background.seats).toEqual(["a", "b", NEW_TAB]);
    expect([...background.arriving]).toEqual(["b"]);
    // Left for a tab that was already in the row, New tab closed: it folds.
    const left = next(background, ["a", "b"], false, "b");
    expect([...left.leaving]).toEqual([NEW_TAB]);
  });
});
