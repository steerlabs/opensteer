import { useCallback, useState } from "react";
import { clampPaneSize, readPersistedPaneSize, type PaneSizeRange } from "../pane-resize-handle.js";

const dockWidthKey = "opensteer.dock-width";

// What is kept has no fixed ceiling. Only the room beside the open place limits it.
export const dockWidthRange: PaneSizeRange = {
  defaultValue: 400,
  max: Number.POSITIVE_INFINITY,
  min: 340,
  step: 20,
};

/**
 * The place in the middle keeps at least this much beside the dock: a wide kept dock gives way,
 * and the dock's seam pulled far past it puts the place away.
 */
export const sheetFloor = 240;

/**
 * The docked conversation's width as this device keeps it: pixels, or `"half"`, an even split
 * with the place, which stays even as the window or the sidebar changes the room.
 */
export type DockWidth = number | "half";

/** What the room beside the sidebar allows the dock: its most, and its share of an even split. */
export interface DockRoom {
  readonly max: number;
  readonly half: number;
}

/**
 * The room a workspace `width` wide gives the dock, when the place's sheet stands inside
 * `gutters`. The dock's seam lies over the gutter right of the sheet, so in an even split it
 * stands at the middle of the room, with as much on either side of it.
 */
export function dockRoom(
  width: number,
  gutters: { readonly left: number; readonly right: number },
): DockRoom {
  const max = Math.max(dockWidthRange.min, width - sheetFloor - gutters.left - gutters.right);
  return { max, half: clampPaneSize((width - gutters.right) / 2, dockWidthRange.min, max) };
}

export function sameDockRoom(one: DockRoom, other: DockRoom): boolean {
  return one.max === other.max && one.half === other.half;
}

/** The width the dock shows for what is kept, in this room. */
export function dockWidthIn(kept: DockWidth, room: DockRoom): number {
  return kept === "half" ? room.half : Math.min(kept, room.max);
}

export function readDockWidth(storage: Pick<Storage, "getItem"> = localStorage): DockWidth {
  return storage.getItem(dockWidthKey) === "half"
    ? "half"
    : readPersistedPaneSize(dockWidthKey, dockWidthRange, storage);
}

/** The dock's width as this device keeps it, and the commit that keeps another. */
export function useDockWidth() {
  const [kept, setKept] = useState(() => readDockWidth());
  const keep = useCallback((next: DockWidth) => {
    const value =
      next === "half" ? next : clampPaneSize(next, dockWidthRange.min, dockWidthRange.max);
    setKept(value);
    try {
      localStorage.setItem(dockWidthKey, String(value));
    } catch {
      // A preference only: the width still applies for this window.
    }
  }, []);
  return [kept, keep] as const;
}
