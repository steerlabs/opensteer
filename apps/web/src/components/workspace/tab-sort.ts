import {
  organizedTabs,
  pinnedTabIds,
  type TabGroupColor,
  type TabId,
  type TabLayout,
  type TabLayoutItem,
} from "@opensteer/core";
import type { TabOrganizeInput } from "@opensteer/protocol";
import { pinTabInput, stripOf, type TabStrip, type TabStripEntry } from "@opensteer/client/host";
import { sortRest, type SortGeometry, type SortSlot as RowSlot } from "./row-sort.js";

type BrowserTabGroupColor = TabGroupColor;
/** A drop: one tab or a whole group, to a place in the list or, for a tab, among the pins. */
export interface TabMove {
  readonly item: { readonly tabIds: readonly string[] } | { readonly groupId: string };
  readonly to: ListPlace | PinPlace;
}
/** Into a group or the list's top level, before a row or at the end. A pin dropped here is unpinned. */
interface ListPlace {
  readonly groupId: string | null;
  readonly before: { readonly tabId: string } | { readonly groupId: string } | null;
}
/** Among the pins, before one of them or last. */
interface PinPlace {
  readonly pinned: true;
  readonly before: { readonly tabId: string } | null;
}

/**
 * The tab list as drag-and-drop sees it: the visible rows in layout order,
 * every kind alike, each tab with the group it sits in.
 */
export type SortRow =
  | {
      readonly kind: "tab";
      readonly key: string;
      readonly tabId: string;
      readonly group: SortGroup | null;
    }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly groupId: string;
      readonly color: BrowserTabGroupColor;
      readonly collapsed: boolean;
    };
export interface SortGroup {
  readonly id: string;
  readonly color: BrowserTabGroupColor;
}

/**
 * Where a lifted row can land: in the gap before row `gap` of the rows left
 * behind, in a group or at the top level, or onto a collapsed group's header
 * (`onto`, that row's key).
 */
export interface SortSlot extends RowSlot {
  readonly group: SortGroup | null;
  readonly before: { readonly tabId: string } | { readonly groupId: string } | null;
}

/**
 * Every place the row at `from` can land. A tab lands at the top level or
 * inside a group; at the foot of an expanded group it lands first inside,
 * then, half a row on, after it; onto the middle of a collapsed header it
 * joins that group. A group lands only between top-level rows. Without
 * geometry (the keyboard) every `y` is 0.
 */
export function sortSlots(
  rows: readonly SortRow[],
  from: number,
  geometry: SortGeometry | null,
): SortSlot[] {
  const lifted = rows[from]!;
  const rest = rows.filter((_, index) => index !== from);
  // Where each other row stands once the lifted row's own space closes up.
  const { step, heights, at } = sortRest(geometry, from, rows.length);
  const collapsed = (row: SortRow | undefined) => row?.kind === "group" && row.collapsed;
  // Rows below the lifted one, in the rest's numbering, sit one place further on in `rows`.
  const below = (index: number) => index >= from;
  // A group the lifted tab alone fills is gone once it leaves: land before what follows it.
  const anchorAt = (gap: number): SortSlot["before"] => {
    const next = rest[gap];
    const emptied =
      lifted.kind === "tab" &&
      next?.kind === "group" &&
      lifted.group?.id === next.groupId &&
      !rest.some((row) => row.kind === "tab" && row.group?.id === next.groupId);
    return anchor(emptied ? rest[gap + 1] : next);
  };
  const slots: SortSlot[] = [];
  for (let gap = 0; gap <= rest.length; gap++) {
    const previous = rest[gap - 1];
    const next = rest[gap];
    if (next?.kind === "tab" && next.group) {
      if (lifted.kind === "tab")
        slots.push({
          gap,
          group: next.group,
          before: { tabId: next.tabId },
          onto: null,
          y: at(gap),
        });
      continue;
    }
    if (lifted.kind === "group") {
      slots.push({ gap, group: null, before: anchor(next), onto: null, y: at(gap) });
      continue;
    }
    // Hovering a collapsed header holds the list still, so it stands where it always stood
    // and its middle drops into it. The gap past it, where the lifted row would take the
    // header's own place, moves half a row further out; the row's own place never moves.
    const y =
      at(gap) +
      (collapsed(previous) && below(gap - 1) ? step / 2 : 0) -
      (collapsed(next) && !below(gap) ? step / 2 : 0);
    // A group's foot: after its last member, or its expanded header when no member is left.
    const foot =
      previous?.kind === "tab"
        ? previous.group
        : previous?.kind === "group" && !previous.collapsed
          ? { id: previous.groupId, color: previous.color }
          : null;
    if (foot) slots.push({ gap, group: foot, before: null, onto: null, y: y - step / 4 });
    slots.push({
      gap,
      group: null,
      before: anchorAt(gap),
      onto: null,
      y: y + (foot ? step / 4 : 0),
    });
    if (next?.kind === "group" && next.collapsed)
      slots.push({
        gap: null,
        group: { id: next.groupId, color: next.color },
        before: null,
        onto: next.key,
        y: geometry ? geometry.boxes[below(gap) ? gap + 1 : gap]!.top + heights[gap]! / 2 : 0,
      });
  }
  return slots;
}

function anchor(row: SortRow | undefined): SortSlot["before"] {
  if (!row) return null;
  return row.kind === "group" ? { groupId: row.groupId } : { tabId: row.tabId };
}

/** The slot the row already stands in. */
export function homeSlot(rows: readonly SortRow[], from: number, slots: readonly SortSlot[]) {
  const lifted = rows[from]!;
  const group = lifted.kind === "tab" ? (lifted.group?.id ?? null) : null;
  return slots.findIndex((slot) => slot.gap === from && (slot.group?.id ?? null) === group);
}

/** The move a drop on `slot` makes, or null when everything would stay where it is. */
export function slotMove(
  rows: readonly SortRow[],
  from: number,
  slots: readonly SortSlot[],
  slot: number,
): TabMove | null {
  const target = slots[slot];
  if (!target || slot === homeSlot(rows, from, slots)) return null;
  return moveTo(rows[from]!, target);
}

/** The move that puts `lifted` in `slot`: for a pin out of its tiles, every slot is one. */
export function moveTo(lifted: SortRow, slot: SortSlot): TabMove {
  return {
    item: lifted.kind === "group" ? { groupId: lifted.groupId } : { tabIds: [lifted.tabId] },
    to: { groupId: slot.group?.id ?? null, before: slot.before },
  };
}

/** The move that makes `tabId` the pin at `index`, counted among the pins once it is one. */
export function pinMove(pinned: readonly string[], tabId: string, index: number): TabMove {
  const before = pinned.filter((id) => id !== tabId)[index];
  return {
    item: { tabIds: [tabId] },
    to: { pinned: true, before: before === undefined ? null : { tabId: before } },
  };
}

/** The move that takes a tab to the list's top, where a pin leaving its tiles first stands. */
export function listHeadMove(strip: TabStrip, tabId: string): TabMove {
  const head = strip.entries[0];
  return {
    item: { tabIds: [tabId] },
    to: {
      groupId: null,
      before: !head
        ? null
        : head.kind === "tab"
          ? { tabId: head.tabId }
          : { groupId: head.group.groupId },
    },
  };
}

/**
 * The Host's organize command for a drop. A group anchor stands for its first
 * member that is not moving, which the Host reads as that group's place in
 * the top level; a whole group moves as all its members, in order, as one
 * block, and with no anchor goes to the end. A drop before a group with no
 * member left to name it cannot be said, so it moves nothing.
 */
export function organizeInput(move: TabMove, layout: TabLayout): TabOrganizeInput | null {
  const group = (groupId: string) => {
    const item = layout.items.find(
      (item) => item.kind === "group" && item.group.groupId === groupId,
    );
    return item?.kind === "group" ? item.group : undefined;
  };
  const lifted = "groupId" in move.item ? group(move.item.groupId) : undefined;
  if ("groupId" in move.item && !lifted?.tabIds.length) return null;
  const tabIds = ("tabIds" in move.item ? move.item.tabIds : (lifted?.tabIds ?? [])).map(
    (id) => id as TabId,
  );
  if ("pinned" in move.to) {
    const before = (move.to.before?.tabId as TabId | undefined) ?? null;
    return lifted || tabIds.length !== 1 ? null : pinTabInput(tabIds[0]!, before);
  }
  const before = move.to.before;
  const beforeTabId =
    before && "groupId" in before
      ? group(before.groupId)?.tabIds.find((id) => !tabIds.includes(id))
      : (before?.tabId as TabId | undefined);
  if (before && !beforeTabId) return null;
  const anchor = beforeTabId ? { beforeTabId } : {};
  if (lifted) return { tabIds, group: { groupId: lifted.groupId }, ...anchor };
  const pinned = new Set(pinnedTabIds(layout));
  return {
    tabIds,
    group: move.to.groupId
      ? {
          groupId: move.to.groupId as Extract<
            TabOrganizeInput["group"],
            { groupId: unknown }
          >["groupId"],
        }
      : null,
    // Said only of a pin: without it a pin stays one, at the foot of the pins.
    ...(tabIds.some((id) => pinned.has(id)) ? { pinned: false } : {}),
    ...anchor,
  };
}

/**
 * The strip as a move leaves it, by the Host's own rules: what the list shows
 * from the drop until the Host answers. A move the Host would refuse (its
 * anchor or group is gone, or every pin's place is taken) leaves the strip as
 * it is. Applied to the Host's answer, it changes nothing.
 */
export function movedStrip(strip: TabStrip, move: TabMove): TabStrip {
  const entries = new Map<TabLayoutItem, TabStripEntry>(
    strip.entries.map((entry) => [
      entry.kind === "tab"
        ? { kind: "tab", tabId: entry.tabId }
        : { kind: "group", group: { ...entry.group, tabIds: [...entry.tabIds] } },
      entry,
    ]),
  );
  const items: TabLayoutItem[] = [
    ...strip.pinned.map((tabId): TabLayoutItem => ({ kind: "tab", tabId, pinned: true })),
    ...entries.keys(),
  ];
  const input = organizeInput(move, { revision: 0, items });
  if (!input) return strip;
  let moved: TabLayoutItem[];
  try {
    moved = organizedTabs(items, input);
  } catch {
    return strip;
  }
  const groups = new Map(
    strip.entries.flatMap((entry) =>
      entry.kind === "group" ? [[entry.group.groupId, entry.group] as const] : [],
    ),
  );
  return stripOf(
    pinnedTabIds({ items: moved }),
    moved.flatMap((item): TabStripEntry[] => {
      const kept = entries.get(item);
      if (kept) return [kept];
      if (item.kind === "tab") return item.pinned ? [] : [{ kind: "tab", tabId: item.tabId }];
      // No strip draws a group with no tab.
      const { groupId, tabIds } = item.group;
      const group = groups.get(groupId) ?? item.group;
      return tabIds.length ? [{ kind: "group", group, tabIds }] : [];
    }),
  );
}

/** Where a slot is, in words, for the live region. */
export function slotWords(
  rows: readonly SortRow[],
  from: number,
  slot: SortSlot,
  title: (row: SortRow) => string,
): string {
  const rest = rows.filter((_, index) => index !== from);
  if (slot.onto !== null) {
    const target = rest.find((row) => row.key === slot.onto);
    return target ? `Into ${title(target)}` : "";
  }
  if (slot.group) {
    const id = slot.group.id;
    const inGroup = (row: SortRow) => row.kind === "tab" && row.group?.id === id;
    const header = rest.find((row) => row.kind === "group" && row.groupId === id);
    const position = rest.slice(0, slot.gap!).filter(inGroup).length + 1;
    return `In ${header ? title(header) : "the group"}, ${position} of ${rest.filter(inGroup).length + 1}`;
  }
  const next = rest[slot.gap!];
  return next ? `Before ${title(next)}` : "At the end";
}
