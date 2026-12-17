import { useCallback, useState } from "react";
import type { TabStrip } from "@opensteer/client/host";

/** New tab's seat at the row's end, among the tabs' ids. */
export const NEW_TAB = "new-tab";

/**
 * The strip's row as it is drawn: one line of seats, the Host's tabs in their
 * one order, the pins first, with each group's chip before its tabs, and New
 * tab at the end. To that it adds what a browser's strip does. A tab that comes into the row
 * unfolds where it stands; one that goes (closed, or put away with its
 * group) stays where it stood until it has folded away; and the tab New tab
 * opens takes New tab's seat, so neither moves.
 */
export interface TabRow {
  readonly strip: TabStrip;
  readonly launcher: boolean;
  /** Tabs and group chips by id, and New tab, in the row's order. */
  readonly seats: readonly string[];
  /** The seats that are group chips. */
  readonly chips: ReadonlySet<string>;
  /** The seats that are pins, one folding away included: they lead the row. */
  readonly pins: ReadonlySet<string>;
  /** Seats that came into this row: they unfold. */
  readonly arriving: ReadonlySet<string>;
  /** Seats whose tab has gone: they fold away, then are settled out of the row. */
  readonly leaving: ReadonlySet<string>;
}

/** The row for `strip`, drawn after `held` (null for a strip's first row, where nothing moves). */
export function drawTabRow(
  held: TabRow | null,
  strip: TabStrip,
  launcher: boolean,
  shownKey: string | null,
): TabRow {
  const chips = new Set<string>();
  const next: string[] = [...strip.pinned];
  for (const entry of strip.entries) {
    if (entry.kind === "tab") next.push(entry.tabId);
    else {
      chips.add(entry.group.groupId);
      next.push(entry.group.groupId, ...(entry.group.collapsed ? [] : entry.tabIds));
    }
  }
  if (launcher) next.push(NEW_TAB);
  const stood = new Set(held?.seats);
  const opened = held ? next.filter((key) => !stood.has(key) && !chips.has(key)) : [];
  // New tab left for the tab it opened is that tab now; left any other way, it closed.
  const handed =
    held?.launcher === true && !launcher && shownKey !== null && opened.includes(shownKey);
  const seats = lingering(held?.seats ?? [], next, (key) =>
    // A group with no tab left is gone at once: only a tab folds.
    key === NEW_TAB ? !handed : !held?.chips.has(key),
  );
  const drawn = new Set(next);
  const leaving = new Set(seats.filter((key) => !drawn.has(key)));
  return {
    strip,
    launcher,
    seats,
    chips,
    pins: new Set([
      ...strip.pinned,
      ...(held ? [...held.pins].filter((key) => leaving.has(key)) : []),
    ]),
    arriving: new Set(opened.filter((key) => !(handed && key === shownKey))),
    leaving,
  };
}

/** The row once `key` has folded away. A seat that came back meanwhile stays. */
export function settleTabRow(row: TabRow, key: string): TabRow {
  if (!row.leaving.has(key)) return row;
  const without = (keys: Iterable<string>) => [...keys].filter((held) => held !== key);
  return { ...row, seats: without(row.seats), leaving: new Set(without(row.leaving)) };
}

/** `next`, with the keys of `shown` that `stays` holds kept where they stood. */
function lingering(
  shown: readonly string[],
  next: readonly string[],
  stays: (key: string) => boolean,
): readonly string[] {
  const kept = new Set(next);
  const after = new Map<string | null, string[]>();
  let anchor: string | null = null;
  for (const key of shown) {
    if (kept.has(key)) anchor = key;
    else if (stays(key)) after.set(anchor, [...(after.get(anchor) ?? []), key]);
  }
  if (!after.size) return next;
  return [null, ...next].flatMap((key) => [
    ...(key === null ? [] : [key]),
    ...(after.get(key) ?? []),
  ]);
}

/** The row to draw now, and what a seat calls once it has folded away. */
export function useTabRow(
  strip: TabStrip,
  launcher: boolean,
  shownKey: string | null,
): { readonly row: TabRow; readonly settle: (key: string) => void } {
  const [held, setHeld] = useState(() => drawTabRow(null, strip, launcher, shownKey));
  const row =
    held.strip === strip && held.launcher === launcher
      ? held
      : drawTabRow(held, strip, launcher, shownKey);
  if (row !== held) setHeld(row);
  const settle = useCallback((key: string) => setHeld((now) => settleTabRow(now, key)), []);
  return { row, settle };
}
