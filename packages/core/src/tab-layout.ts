/**
 * The rules of the one tab order: where a tab goes, what moves with it, and where pins stand. The
 * Home's store, the mock Host and every app ask these, so an app draws a move as the Home makes it.
 *
 * Pinned tabs always head the layout, at most `pinnedTabsMax` of them, and never sit in a group.
 * Whatever names a place across that line lands on its own side of it: a link opened from a pin
 * heads the list, and a pin moved far down by an app from before pins is the last pin.
 *
 * Every function returns a new order and leaves the one it was given as it was.
 */
import { createId, type TabGroupId, type TabId } from "./ids.js";
import { refused } from "./opensteer-error.js";
import {
  TabGroupSchema,
  pinnedTabsMax,
  type ClosedPosition,
  type TabGroup,
  type TabLayout,
} from "./tabs.js";

/** Said to a person who pins one more than `pinnedTabsMax`, by the app before it asks and by the Home. */
export const pinnedTabsFullWords = `You can pin up to ${pinnedTabsMax} tabs. Unpin one first.`;

/** Why a Guest tab has no Pin: it keeps nothing once closed, and a pin is there to be kept. */
export const guestTabPinWords = "A Guest tab can't be pinned. Guest keeps nothing once it closes.";

export type TabLayoutItem = TabLayout["items"][number];
type TabLayoutItems = readonly TabLayoutItem[];

/** Where a person or an agent puts tabs: into a group, or at the top level among or after the pins. */
export interface TabArrangement {
  readonly tabIds: readonly TabId[];
  readonly group:
    | { readonly groupId: TabGroupId }
    | Pick<TabGroup, "name" | "color">
    /** The top level. */
    | null;
  /** The tab they go before, or the end. A group's first member names that group's own place. */
  readonly beforeTabId?: TabId | undefined;
  /** Pins or unpins them; absent, each stays as it is. A pin leaves its group. */
  readonly pinned?: boolean | undefined;
}

/** Every open tab, in order: the pins, then the list. */
export function tabLayoutIds({ items }: { readonly items: TabLayoutItems }): TabId[] {
  return items.flatMap((item) => (item.kind === "tab" ? [item.tabId] : item.group.tabIds));
}

export function tabGroupOf(
  { items }: { readonly items: TabLayoutItems },
  tabId: TabId,
): TabGroupId | null {
  for (const item of items)
    if (item.kind === "group" && item.group.tabIds.includes(tabId)) return item.group.groupId;
  return null;
}

export function pinnedTabIds({ items }: { readonly items: TabLayoutItems }): TabId[] {
  return items.flatMap((item) => (isPin(item) ? [item.tabId] : []));
}

/** Whether the pins head the layout, as they must in every saved one. */
export function pinsLead(items: TabLayoutItems): boolean {
  return items.findLastIndex(isPin) < listStart(items);
}

/**
 * The tab that names the first place in the list, after the pins: to put a tab at its top, put it
 * before this one. Undefined with no tab in the list, where the end is the top.
 */
export function listHead({ items }: { readonly items: TabLayoutItems }): TabId | undefined {
  return tabLayoutIds({ items: items.slice(listStart(items)) })[0];
}

export function withoutTabs(items: TabLayoutItems, tabIds: ReadonlySet<TabId>): TabLayoutItem[] {
  return items.flatMap((item): TabLayoutItem[] => {
    if (item.kind === "tab") return tabIds.has(item.tabId) ? [] : [item];
    // A group that loses no tab is the same group, so nothing that draws it redraws.
    return item.group.tabIds.some((id) => tabIds.has(id))
      ? [withMembers(item, (members) => members.filter((id) => !tabIds.has(id)))]
      : [item];
  });
}

/** Where a tab stands, to put it back after a close: before what follows it there, or last. */
export function tabPosition(items: TabLayoutItems, tabId: TabId): ClosedPosition {
  const at = blockOf(items, tabId);
  const block = items[at];
  if (block?.kind === "group") {
    const { groupId, tabIds } = block.group;
    return { groupId, beforeTabId: tabIds[tabIds.indexOf(tabId) + 1] ?? null };
  }
  const pinned = block !== undefined && isPin(block);
  // The pins are a place of their own: the last of them is followed by nothing.
  const after = items.slice(at + 1, pinned ? listStart(items) : undefined);
  return {
    groupId: null,
    beforeTabId: tabLayoutIds({ items: after })[0] ?? null,
    ...(pinned ? { pinned: true as const } : {}),
  };
}

/**
 * A tab that joins the layout where it last stood, or at the end. A gone group is never made
 * again: the tab returns to the top level. With every pin's place taken, a tab that closed pinned
 * heads the list.
 */
export function withTab(
  items: TabLayoutItems,
  tabId: TabId,
  position?: ClosedPosition | null,
): TabLayoutItem[] {
  const start = listStart(items);
  const at = position?.beforeTabId ? blockOf(items, position.beforeTabId) : -1;
  if (position?.pinned) {
    if (start >= pinnedTabsMax) return insertedAt(items, start, [{ kind: "tab", tabId }]);
    return insertedAt(items, at < 0 ? start : Math.min(at, start), [pin(tabId)]);
  }
  const group = position?.groupId ? groupItem(items, position.groupId) : undefined;
  if (group)
    return items.map((item) =>
      item === group
        ? withMembers(group, (members) => inserted(members, [tabId], position?.beforeTabId))
        : item,
    );
  const place = position?.groupId || at < 0 ? items.length : Math.max(at, start);
  return insertedAt(items, place, [{ kind: "tab", tabId }]);
}

/** A tab another one opened: beside it, in its group. One opened from a pin heads the list. */
export function withOpenedTab(
  items: TabLayoutItems,
  tabId: TabId,
  openerTabId: TabId,
): TabLayoutItem[] {
  const opener = tabPosition(items, openerTabId);
  return opener.pinned
    ? insertedAt(items, listStart(items), [{ kind: "tab", tabId }])
    : withTab(items, tabId, opener);
}

/** A tab placed right after another, in its group. After a pin, it heads the list. */
export function withTabAfter(
  items: TabLayoutItems,
  tabId: TabId,
  afterTabId: TabId,
): TabLayoutItem[] {
  const at = blockOf(items, afterTabId);
  const after = items[at];
  if (after?.kind === "group")
    return items.map((item) =>
      item === after
        ? withMembers(after, (members) =>
            insertedAt(members, members.indexOf(afterTabId) + 1, [tabId]),
          )
        : item,
    );
  const place = after ? Math.max(at + 1, listStart(items)) : items.length;
  return insertedAt(items, place, [{ kind: "tab", tabId }]);
}

/**
 * Moves, groups, pins and unpins tabs, or refuses in words a person can read.
 *
 * At the top level a group's place is named by its first member that is not moving. A whole group
 * moves as one block, before its anchor's block or to the end. Any other anchor outside the
 * destination is a conflict: the list changed since it was read.
 */
export function organizedTabs(
  items: TabLayoutItems,
  move: TabArrangement,
  newGroupId: () => TabGroupId = () => createId("tabGroup"),
): TabLayoutItem[] {
  const ids = new Set(move.tabIds);
  const listed = new Set(tabLayoutIds({ items }));
  const before = move.beforeTabId;
  if (!ids.size || ids.size !== move.tabIds.length)
    throw refused("bad_request", "Supply unique tab IDs within the mutation limit.");
  if (move.pinned && move.group) throw refused("bad_request", "A pinned tab cannot be in a group.");
  if (move.tabIds.some((id) => !listed.has(id)))
    throw refused("not_found", "A tab is no longer open.");
  if (before && (ids.has(before) || !listed.has(before)))
    throw refused("conflict", "The destination tab is no longer a valid anchor.");

  const into = move.group && "groupId" in move.group ? move.group.groupId : null;
  const target = into ? groupItem(items, into) : undefined;
  if (into && !target) throw refused("not_found", "Tab group not found.");
  const anchorGroupId = before ? tabGroupOf({ items }, before) : null;
  const whole =
    target !== undefined &&
    target.group.tabIds.length === ids.size &&
    target.group.tabIds.every((id) => ids.has(id));
  const outside = before !== undefined && anchorGroupId !== into;
  const creating = move.group !== null && "name" in move.group ? move.group : null;
  const heads =
    move.group === null &&
    anchorGroupId !== null &&
    groupItem(items, anchorGroupId)?.group.tabIds.find((id) => !ids.has(id)) === before;
  if (outside && !creating && !whole && !heads)
    throw refused("conflict", "The anchor belongs to another destination.");

  const rest = withoutTabs(items, ids);
  const start = listStart(rest);
  /** The top-level place the anchor names, or the end. */
  const placeIn = (order: TabLayoutItems) => (before ? blockOf(order, before) : order.length);

  if (target) {
    if (whole && (outside || !before)) {
      const others = rest.filter((item) => item.kind === "tab" || item.group.groupId !== into);
      return insertedAt(others, Math.max(placeIn(others), start), [
        withMembers(target, () => [...move.tabIds]),
      ]);
    }
    return rest.map((item) =>
      item.kind === "group" && item.group.groupId === into
        ? withMembers(item, (members) => inserted(members, move.tabIds, before))
        : item,
    );
  }
  if (creating) {
    const group = TabGroupSchema.parse({
      name: creating.name,
      color: creating.color,
      groupId: newGroupId(),
      collapsed: false,
      tabIds: [...move.tabIds],
    });
    // Without an anchor it takes the place of the first block a member leaves.
    const at = before
      ? placeIn(rest)
      : items.findIndex((item) =>
          item.kind === "tab" ? ids.has(item.tabId) : item.group.tabIds.some((id) => ids.has(id)),
        );
    return insertedAt(rest, Math.max(at, start), [{ kind: "group", group }]);
  }

  const wasPinned = new Set(pinnedTabIds({ items }));
  const pins = move.tabIds.filter((id) => move.pinned ?? wasPinned.has(id));
  if (start + pins.length > Math.max(pinnedTabsMax, wasPinned.size))
    throw refused("conflict", pinnedTabsFullWords);
  const at = placeIn(rest);
  const others = move.tabIds.filter((id) => !pins.includes(id));
  return [
    ...insertedAt(rest.slice(0, start), Math.min(at, start), pins.map(pin)),
    ...insertedAt(
      rest.slice(start),
      Math.max(at - start, 0),
      others.map((tabId) => ({ kind: "tab" as const, tabId })),
    ),
  ];
}

function pin(tabId: TabId): TabLayoutItem {
  return { kind: "tab", tabId, pinned: true };
}

function isPin(item: TabLayoutItem): item is Extract<TabLayoutItem, { kind: "tab" }> {
  return item.kind === "tab" && item.pinned === true;
}

/** Which top-level item is this tab, or the group that holds it. */
function blockOf(items: TabLayoutItems, tabId: TabId): number {
  return items.findIndex((item) =>
    item.kind === "tab" ? item.tabId === tabId : item.group.tabIds.includes(tabId),
  );
}

/** Where the list starts: the number of pins ahead of it. */
function listStart(items: TabLayoutItems): number {
  const first = items.findIndex((item) => !isPin(item));
  return first < 0 ? items.length : first;
}

type GroupItem = Extract<TabLayoutItem, { kind: "group" }>;

function groupItem(items: TabLayoutItems, groupId: TabGroupId): GroupItem | undefined {
  return items.find(
    (item): item is GroupItem => item.kind === "group" && item.group.groupId === groupId,
  );
}

/** Members with these put before one of them, or last when it is not there. */
function inserted(
  members: readonly TabId[],
  tabIds: readonly TabId[],
  before: TabId | null | undefined,
): TabId[] {
  const at = before ? members.indexOf(before) : -1;
  return insertedAt(members, at < 0 ? members.length : at, tabIds);
}

/** `toSpliced`, which the phone's engine lacks. */
function insertedAt<T>(list: readonly T[], at: number, added: readonly T[]): T[] {
  return [...list.slice(0, at), ...added, ...list.slice(at)];
}

function withMembers(item: GroupItem, change: (members: TabId[]) => TabId[]): GroupItem {
  return { kind: "group", group: { ...item.group, tabIds: change(item.group.tabIds) } };
}
