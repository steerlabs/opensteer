import { expect, it } from "vitest";
import { pinnedTabsMax, type TabGroupId, type TabId, type TabLayout } from "@opensteer/core";
import { tabStrip, type TabStrip } from "@opensteer/client/host";
import { nearestTile } from "./row-sort.js";
import {
  listHeadMove,
  movedStrip,
  organizeInput,
  pinMove,
  slotMove,
  sortSlots,
  type SortRow,
  type TabMove,
} from "./tab-sort.js";

const id = (value: string) => value as TabId;
const group = (groupId: string, tabIds: string[]) => ({
  kind: "group" as const,
  group: {
    groupId: groupId as TabGroupId,
    name: groupId,
    color: "blue" as const,
    collapsed: false,
    tabIds: tabIds.map(id),
  },
});
// a · G[b c] · d · H[e]
const layout: TabLayout = {
  revision: 1,
  items: [
    { kind: "tab", tabId: id("a") },
    group("G", ["b", "c"]),
    { kind: "tab", tabId: id("d") },
    group("H", ["e"]),
  ],
};
const rows: SortRow[] = layout.items.flatMap((item): SortRow[] =>
  item.kind === "tab"
    ? [{ kind: "tab", key: item.tabId, tabId: item.tabId, group: null }]
    : [
        {
          kind: "group",
          key: item.group.groupId,
          groupId: item.group.groupId,
          color: "blue",
          collapsed: false,
        },
        ...item.group.tabIds.map((tabId): SortRow => ({
          kind: "tab",
          key: tabId,
          tabId,
          group: { id: item.group.groupId, color: "blue" },
        })),
      ],
);
const at = (key: string) => rows.findIndex((row) => row.key === key);
/** The command a drop makes on the top-level slot just before row `beforeKey`, or at the end. */
function dropAtTop(lifted: string, beforeKey: string | null) {
  const from = at(lifted);
  const slots = sortSlots(rows, from, null);
  const rest = rows.filter((_, index) => index !== from);
  const gap = beforeKey === null ? rest.length : rest.findIndex((row) => row.key === beforeKey);
  const slot = slots.findIndex((candidate) => candidate.gap === gap && candidate.group === null);
  const move = slotMove(rows, from, slots, slot);
  return move && organizeInput(move, layout);
}

it("a drop before a group names the group's place by its first member that is not moving", () => {
  // A loose tab before G: G's first member stands for G's place in the top level.
  expect(dropAtTop("d", "G")).toEqual({ tabIds: ["d"], group: null, beforeTabId: "b" });
  // G's own first member, out before G: it cannot anchor itself, so its neighbour does.
  expect(dropAtTop("b", "G")).toEqual({ tabIds: ["b"], group: null, beforeTabId: "c" });
});

it("a whole group moves as one block, before another group or to the end", () => {
  expect(dropAtTop("G", "H")).toEqual({
    tabIds: ["b", "c"],
    group: { groupId: "G" },
    beforeTabId: "e",
  });
  expect(dropAtTop("G", null)).toEqual({ tabIds: ["b", "c"], group: { groupId: "G" } });
});

it("a drop before a group with no member left to name its place moves nothing", () => {
  const empty: TabLayout = {
    revision: 1,
    items: [{ kind: "tab", tabId: id("a") }, group("E", [])],
  };
  expect(
    organizeInput(
      { item: { tabIds: ["a"] }, to: { groupId: null, before: { groupId: "E" } } },
      empty,
    ),
  ).toBeNull();
});

/** A strip in short: tabs by ID, a group as `G[b c]`. */
const words = (strip: TabStrip) =>
  strip.entries
    .map((entry) =>
      entry.kind === "tab" ? entry.tabId : `${entry.group.groupId}[${entry.tabIds.join(" ")}]`,
    )
    .join(" ");
const strip = tabStrip(layout, { has: () => true });
/** The move a drop on the slot just before row `beforeKey` (or at the end) makes, in or out of a group. */
function dropMove(lifted: string, beforeKey: string | null, inGroup: string | null): TabMove {
  const from = at(lifted);
  const slots = sortSlots(rows, from, null);
  const rest = rows.filter((_, index) => index !== from);
  const gap = beforeKey === null ? rest.length : rest.findIndex((row) => row.key === beforeKey);
  const slot = slots.findIndex(
    (candidate) => candidate.gap === gap && (candidate.group?.id ?? null) === inGroup,
  );
  return slotMove(rows, from, slots, slot)!;
}

it("the list shows a drop at once, as the Host will order it, and the Host's answer changes nothing", () => {
  for (const [move, after] of [
    // Down the top level, past a group.
    [dropMove("a", "d", null), "G[b c] a d H[e]"],
    // Into a group, between its members.
    [dropMove("d", "c", "G"), "a G[b d c] H[e]"],
    // Out of a group at its foot, right after it.
    [dropMove("c", "d", null), "a G[b] c d H[e]"],
    // A group's only member out: the Host keeps the emptied group, and no list draws it.
    [dropMove("e", null, null), "a G[b c] d e"],
    // A whole group, before another one and to the end.
    [dropMove("G", "H", null), "a d G[b c] H[e]"],
    [dropMove("G", null, null), "a d H[e] G[b c]"],
    // Onto a collapsed group's header: its foot.
    [{ item: { tabIds: ["a"] }, to: { groupId: "H", before: null } }, "G[b c] d H[e a]"],
  ] as const) {
    const shown = movedStrip(strip, move);
    expect(words(shown)).toBe(after);
    expect(shown.ordered).toEqual(after.match(/\b[a-z]\b/g));
    // The Host's answer is that order: the move over it is the same order.
    expect(words(movedStrip(shown, move))).toBe(after);
  }
});

it("a move whose anchor or group is gone shows nothing moved, as the Host refuses it", () => {
  expect(
    movedStrip(strip, { item: { tabIds: ["a"] }, to: { groupId: null, before: { tabId: "x" } } }),
  ).toBe(strip);
  expect(movedStrip(strip, { item: { tabIds: ["a"] }, to: { groupId: "X", before: null } })).toBe(
    strip,
  );
  expect(movedStrip(strip, { item: { groupId: "X" }, to: { groupId: null, before: null } })).toBe(
    strip,
  );
});

// [p q] · a · G[b c] · d · H[e]
const pinnedLayout: TabLayout = {
  revision: 2,
  items: [
    { kind: "tab", pinned: true, tabId: id("p") },
    { kind: "tab", pinned: true, tabId: id("q") },
    ...layout.items,
  ],
};
const pinned = tabStrip(pinnedLayout, { has: () => true });
/** The pins and the list in short: `[p q] a G[b c]`. */
const both = (shown: TabStrip) => `[${shown.pinned.join(" ")}] ${words(shown)}`;

it("shows a drop among the pins, or out of them, at once and as the Host will order it", () => {
  for (const [move, after] of [
    // Into the pins, before one and last; out of a group it leaves the group.
    [pinMove(["p", "q"], "a", 1), "[p a q] G[b c] d H[e]"],
    [pinMove(["p", "q"], "c", 2), "[p q c] a G[b] d H[e]"],
    // Among the pins, counted without the one that moves.
    [pinMove(["p", "q"], "p", 1), "[q p] a G[b c] d H[e]"],
    [pinMove(["p", "q"], "q", 0), "[q p] a G[b c] d H[e]"],
    // Out of them: to the list's top, and into a group, which a pin cannot be in.
    [listHeadMove(pinned, "q"), "[p] q a G[b c] d H[e]"],
    [
      { item: { tabIds: ["p"] }, to: { groupId: "G", before: { tabId: "c" } } },
      "[q] a G[b p c] d H[e]",
    ],
  ] as [TabMove, string][]) {
    const shown = movedStrip(pinned, move);
    expect(both(shown)).toBe(after);
    expect(both(movedStrip(shown, move))).toBe(after);
  }
});

it("says a pin or an unpin only of a tab whose side changes, for a Home that knows neither", () => {
  expect(organizeInput(pinMove(["p", "q"], "a", 0), pinnedLayout)).toEqual({
    beforeTabId: "p",
    group: null,
    pinned: true,
    tabIds: ["a"],
  });
  expect(organizeInput(listHeadMove(pinned, "q"), pinnedLayout)).toEqual({
    beforeTabId: "a",
    group: null,
    pinned: false,
    tabIds: ["q"],
  });
  expect(
    organizeInput({ item: { tabIds: ["a"] }, to: { groupId: null, before: null } }, pinnedLayout),
  ).not.toHaveProperty("pinned");
  // A whole group is no pin.
  expect(
    organizeInput({ item: { groupId: "G" }, to: { before: null, pinned: true } }, pinnedLayout),
  ).toBeNull();
});

it("shows nothing moved when every pin's place is taken", () => {
  const full = tabStrip(
    {
      revision: 1,
      items: [
        ...Array.from({ length: pinnedTabsMax }, (_, at) => ({
          kind: "tab" as const,
          pinned: true as const,
          tabId: id(`p${at}`),
        })),
        ...layout.items,
      ],
    },
    { has: () => true },
  );
  expect(movedStrip(full, pinMove(full.pinned, "a", 0))).toBe(full);
  expect(movedStrip(full, pinMove(full.pinned, "p3", 0)).pinned[0]).toBe("p3");
});

it("keeps a tile until another is clearly nearer, so it never flickers on an edge", () => {
  const tiles = [0, 40, 80].map((x) => ({ x, y: 0 }));
  expect(nearestTile(tiles, 0, 21, 0, 40)).toBe(0);
  expect(nearestTile(tiles, 0, 30, 0, 40)).toBe(1);
  expect(nearestTile(tiles, 2, 5, 3, 40)).toBe(0);
});
