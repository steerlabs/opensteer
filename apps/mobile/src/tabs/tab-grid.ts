import type { TabGroup, TabId } from "@opensteer/core";
import { space } from "../theme.js";

/** One thing the grid lays out in the Host's order: a group's head, or a tab with its group. */
export type GridEntry =
  | { readonly kind: "group"; readonly group: TabGroup }
  | { readonly kind: "tab"; readonly tabId: TabId; readonly group: TabGroup | null };

/** One line of cards, or a group's head across the whole width. */
export type GridRow =
  | { readonly kind: "group"; readonly group: TabGroup }
  | {
      readonly kind: "cards";
      readonly key: string;
      readonly group: TabGroup | null;
      readonly tabIds: readonly TabId[];
    };

/** The space between two cards, across and down. */
export const cardGap = space[12];
/** The gutter the screen or sheet holding the grid keeps on each side of it. */
const gridEdge = space[16];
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
 * The entries as rows of up to `columns` cards, in order. A row never mixes a group's tabs with
 * its neighbours', so a group's head is followed by its own tabs alone; a row is named by its
 * first tab, which keeps a row its place while the tabs after it change.
 */
export function cardRows(entries: readonly GridEntry[], columns: number): readonly GridRow[] {
  const rows: GridRow[] = [];
  let open: { group: TabGroup | null; tabIds: TabId[] } | null = null;
  const close = () => {
    if (open !== null)
      rows.push({ group: open.group, key: open.tabIds[0]!, kind: "cards", tabIds: open.tabIds });
    open = null;
  };
  for (const entry of entries) {
    if (entry.kind === "group") {
      close();
      rows.push(entry);
      continue;
    }
    if (
      open !== null &&
      (open.group?.groupId !== entry.group?.groupId || open.tabIds.length === columns)
    )
      close();
    open ??= { group: entry.group, tabIds: [] };
    open.tabIds.push(entry.tabId);
  }
  close();
  return rows;
}
