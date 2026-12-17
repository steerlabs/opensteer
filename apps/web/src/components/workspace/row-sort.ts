/**
 * What every list drag-and-drop shares, whatever its rows are: where a lifted
 * row can land and how near the pointer is to each place. Each list says what
 * its rows and places mean (`tab-sort.ts`, `task-sort.ts`); `use-row-sort.ts`
 * moves them.
 */

/** A row's place in the list at rest: its offset top and height, and the gap below it. */
export interface SortGeometry {
  readonly boxes: readonly { readonly top: number; readonly height: number }[];
  readonly rowGap: number;
}

/**
 * Where a lifted row can land: in the gap before row `gap` of the rows left
 * behind, or onto a row (`onto`, that row's key). `y` is where the lifted
 * row's centre stands when it sits there.
 */
export interface SortSlot {
  readonly gap: number | null;
  readonly onto: string | null;
  readonly y: number;
}

/** The rows left behind once the row at `from` lifts, where they stand with its space closed up. */
export interface SortRest {
  /** How far the rows the lifted row passes move: its height and the gap after it. */
  readonly step: number;
  /** Each row left behind's top and height, in their own numbering. */
  readonly tops: readonly number[];
  readonly heights: readonly number[];
  /** Where the lifted row's centre stands in the gap before row `gap` of the rows left behind. */
  readonly at: (gap: number) => number;
}

/** The rows left behind by the row at `from` of `count`; without geometry (the keyboard) all 0. */
export function sortRest(geometry: SortGeometry | null, from: number, count: number): SortRest {
  if (!geometry) {
    const zeros = Array.from({ length: count - 1 }, () => 0);
    return { step: 0, tops: zeros, heights: zeros, at: () => 0 };
  }
  const lifted = geometry.boxes[from]!;
  const step = lifted.height + geometry.rowGap;
  const half = lifted.height / 2;
  const tops: number[] = [];
  const heights: number[] = [];
  for (const [index, box] of geometry.boxes.entries()) {
    if (index === from) continue;
    tops.push(box.top - (index > from ? step : 0));
    heights.push(box.height);
  }
  const at = (gap: number) =>
    gap < tops.length
      ? tops[gap]! + half
      : tops.length
        ? tops[tops.length - 1]! + heights[heights.length - 1]! + geometry.rowGap + half
        : lifted.top + half;
  return { step, tops, heights, at };
}

/**
 * The slot nearest the lifted row's centre `y`. Changing slots needs a margin
 * of a sixth of a row, and between two places in one gap two fifths, so a
 * slot never flickers on its edge.
 */
export function nearestSlot(
  slots: readonly SortSlot[],
  current: number,
  y: number,
  rowStep: number,
): number {
  let best = current;
  for (const [index, slot] of slots.entries())
    if (Math.abs(y - slot.y) < Math.abs(y - slots[best]!.y)) best = index;
  if (best === current) return current;
  const sameGap = slots[best]!.gap !== null && slots[best]!.gap === slots[current]!.gap;
  const margin = rowStep * (sameGap ? 0.4 : 1 / 6);
  return Math.abs(y - slots[best]!.y) + margin < Math.abs(y - slots[current]!.y) ? best : current;
}

/** The tile nearest a point, keeping `current` until another is nearer by a sixth of a tile. */
export function nearestTile(
  tiles: readonly { readonly x: number; readonly y: number }[],
  current: number,
  x: number,
  y: number,
  step: number,
): number {
  const far = (index: number) => Math.hypot(tiles[index]!.x - x, tiles[index]!.y - y);
  let best = current;
  for (const index of tiles.keys()) if (far(index) < far(best)) best = index;
  return far(best) + step / 6 < far(current) ? best : current;
}
