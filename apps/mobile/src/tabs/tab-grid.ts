import type { TabStripEntry } from "@opensteer/client/host";
import type { TabGroup, TabGroupId, TabId } from "@opensteer/core";
import { space } from "../theme.js";

/**
 * One card of the grid, in the Host's order: a tab, or a whole group as one card that opens
 * onto its own tabs.
 */
export type GridCell =
  | { readonly kind: "tab"; readonly key: string; readonly tabId: TabId }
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
export const gridEdge = space[16];
/** The narrowest a card is drawn before the grid takes one fewer across. */
const cardLeast = 156;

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
        cells.push({ key: entry.tabId, kind: "tab", tabId: entry.tabId });
      continue;
    }
    const kept = entry.tabIds.filter(keep);
    if (openGroupId !== null) {
      if (entry.group.groupId === openGroupId)
        for (const tabId of kept) cells.push({ key: tabId, kind: "tab", tabId });
      continue;
    }
    if (matches !== null) {
      for (const tabId of kept) cells.push({ key: tabId, kind: "tab", tabId });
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
