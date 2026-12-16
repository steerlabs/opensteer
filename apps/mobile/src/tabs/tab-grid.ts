import type { TabStripEntry } from "@opensteer/client/host";
import type { TabGroup, TabGroupId, TabId } from "@opensteer/core";
import { space } from "../theme.js";

/**
 * One card of the grid, in the Host's order: a tab, or a whole group as one card that opens
 * onto its own tabs.
 */
export type GridCell =
  | {
      readonly kind: "tab";
      readonly key: string;
      readonly tabId: TabId;
      /** The group the tab is in, wherever the grid draws it; null for none. */
      readonly groupId: TabGroupId | null;
    }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly group: TabGroup;
      /** The group's tabs the list shows, in order. */
      readonly tabIds: readonly TabId[];
    };

/** One line of up to `columns` cards. */
export interface GridRow {
  readonly key: string;
  readonly cells: readonly GridCell[];
}

/** The space between two cards, across and down. */
export const cardGap = space[12];
/** The gutter the screen or sheet holding the grid keeps on each side of it. */
export const gridEdge = space[12];
/** The narrowest a card is drawn before the grid takes one fewer across. */
const cardLeast = 158;
/**
 * A card's picture, a little taller than wide, as a phone's browser draws its tabs: a page reads
 * from its top, so a phone's page shows its head and what is under it, and a computer's wider
 * page still shows half its width.
 */
const pictureShape = 4 / 5;
/** The one line under a picture: the tab's mark and its title. */
export const captionHeight = 30;

/** What one card measures in a grid `width` wide, `columns` across. */
export interface CardSize {
  readonly width: number;
  /** The picture alone. */
  readonly picture: number;
  /** The picture, its caption and the gap to the row under it: one row of the grid. */
  readonly row: number;
}

/** A card's size from the grid's own width, so every row is the same height before it is drawn. */
export function cardSize(width: number, columns: number): CardSize {
  const card = Math.max(0, Math.floor((width - 2 * gridEdge - (columns - 1) * cardGap) / columns));
  const picture = Math.round(card / pictureShape);
  return { picture, row: picture + captionHeight + cardGap, width: card };
}

/**
 * How many cards a grid `width` wide shows across: two on any phone, as a phone's browser has
 * it, and one more for each card's width a wider window adds.
 */
export function gridColumns(width: number): number {
  return Math.max(2, Math.floor((width - 2 * gridEdge + cardGap) / (cardLeast + cardGap)));
}

/**
 * The strip as cards. Opened onto a group, its tabs alone. Otherwise each group is one card
 * among the tabs, in its place, unless the list is narrowed (`matches`): then the tabs it keeps
 * are shown each as its own card, wherever they are grouped, so a search finds the tab itself.
 * A group the Host has emptied is left out, as there is nothing to open in it.
 */
export function gridCells(
  strip: readonly TabStripEntry[],
  matches: ReadonlySet<string> | null,
  openGroupId: TabGroupId | null,
): readonly GridCell[] {
  const keep = (tabId: TabId) => matches === null || matches.has(tabId);
  const cells: GridCell[] = [];
  for (const entry of strip) {
    if (entry.kind === "tab") {
      if (openGroupId === null && keep(entry.tabId))
        cells.push({ groupId: null, key: entry.tabId, kind: "tab", tabId: entry.tabId });
      continue;
    }
    const kept = entry.tabIds.filter(keep);
    const { groupId } = entry.group;
    if (openGroupId !== null) {
      if (groupId === openGroupId)
        for (const tabId of kept) cells.push({ groupId, key: tabId, kind: "tab", tabId });
      continue;
    }
    if (matches !== null) {
      for (const tabId of kept) cells.push({ groupId, key: tabId, kind: "tab", tabId });
      continue;
    }
    if (entry.tabIds.length > 0)
      cells.push({
        group: entry.group,
        key: `group:${entry.group.groupId}`,
        kind: "group",
        tabIds: entry.tabIds,
      });
  }
  return cells;
}

/**
 * The cards as rows of up to `columns`, in order. A row is named by its first card, which keeps
 * a row its place while the cards after it change.
 */
export function cardRows(cells: readonly GridCell[], columns: number): readonly GridRow[] {
  const rows: GridRow[] = [];
  for (let start = 0; start < cells.length; start += columns) {
    const slice = cells.slice(start, start + columns);
    rows.push({ cells: slice, key: slice[0]!.key });
  }
  return rows;
}

/** The row a tab is drawn in, as itself or inside its group's card; -1 when it is in none. */
export function rowOfTab(rows: readonly GridRow[], tabId: TabId): number {
  return rows.findIndex((row) =>
    row.cells.some((cell) =>
      cell.kind === "tab" ? cell.tabId === tabId : cell.tabIds.includes(tabId),
    ),
  );
}

/** A single hole closed in this order. A reorder, batch, or replacement doesn't slide its neighbours. */
export function removedCell(before: readonly GridCell[], after: readonly GridCell[]): number {
  if (before.length !== after.length + 1) return -1;
  const at = before.findIndex((cell, index) => cell.key !== after[index]?.key);
  for (let index = at; index < after.length; index++) {
    if (after[index]?.key !== before[index + 1]?.key) return -1;
  }
  return at;
}

/** Start virtualization around the selection, or the newest rows, even in a very long list. */
export function firstGridRow(length: number, selected: number, page: number) {
  return Math.max(
    0,
    Math.min(length - page, selected < 0 ? length : selected - Math.floor(page / 2)),
  );
}
