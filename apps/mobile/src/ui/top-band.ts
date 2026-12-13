import type { NativeEdgeInsets } from "../../modules/native-layout/index.js";
import type { EdgeInsets } from "../layout.js";

/**
 * The row a pane's own top bar stands in: inside iPhone Duo's 82pt band beside
 * its status items, or under the pane's top inset.
 */
export interface TopBand {
  /** UIKit stands a 44pt bar inside this pane's top safe area (Duo inner screen). */
  readonly inBand: boolean;
  /** Pane top -> the 44pt row's top. In band: UIKit's (~28). Otherwise: the content top inset. */
  readonly rowTop: number;
  /** Physical side clearance for the row: the pane's own insets and, in band, the status items (~122 at the trailing pane). */
  readonly left: number;
  readonly right: number;
  /** Pane top -> where content may start under a row standing in the band (82). Out of band: the content top inset. */
  readonly under: number;
}

/** One standard toolbar row, matching UIKit's top-bar extent query. */
export const topBarExtent = 44;

/** Minimum usable row width (4 touch targets) before falling back below the band. */
const leastRow = 4 * topBarExtent;

export function deriveTopBand(input: {
  readonly safe: EdgeInsets;
  readonly clearance: EdgeInsets;
  readonly bar: NativeEdgeInsets | null;
  readonly width: number;
}): TopBand {
  const top = Math.max(input.safe.top, input.clearance.top);
  const left = Math.max(input.safe.left, input.clearance.left);
  const right = Math.max(input.safe.right, input.clearance.right);
  const out: TopBand = { inBand: false, left, right, rowTop: top, under: top };
  const bar = input.bar;
  if (bar === null || ![bar.top, bar.left, bar.right].every(Number.isFinite)) return out;
  const rowBottom = bar.top + topBarExtent;
  const bandLeft = Math.max(left, bar.left);
  const bandRight = Math.max(right, bar.right);
  const inBand =
    bar.top > 0 &&
    rowBottom <= input.safe.top + 0.5 &&
    input.clearance.top <= input.safe.top + 0.5 &&
    (input.width <= 0 || input.width - bandLeft - bandRight >= leastRow);
  return inBand
    ? {
        inBand: true,
        left: bandLeft,
        right: bandRight,
        rowTop: bar.top,
        under: Math.max(top, rowBottom),
      }
    : out;
}

/** Height of a region holding one row: the band in band; otherwise inset + gaps + row. */
export function topRowRegion(
  band: TopBand,
  gap: { readonly above: number; readonly below: number },
): number {
  return band.inBand ? band.under : band.rowTop + gap.above + topBarExtent + gap.below;
}
