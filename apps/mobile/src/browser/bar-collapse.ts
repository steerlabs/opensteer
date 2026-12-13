import { topBarExtent } from "../ui/top-band.js";

/**
 * Pure geometry and worklet interpolation for the Safari-class address capsule collapse.
 * Kept free of `react-native` imports so pure unit tests and UI-thread worklets share one model.
 */

const captionLineHeight = 18;
const captionFontSize = 13;
const fullLabelFontSize = 15;
const headerFontScaleLimit = 1.2;
const pillPadHorizontal = 10;
const pillPadVertical = 8;
const dotSize = 6;
const dotGap = 6;
const minPillWidth = 64;
const maxPillWidth = 260;
const columnMargin = 16;

export const miniLabelScale = captionFontSize / fullLabelFontSize;

export interface CapsuleTarget {
  /** Bar physical-left origin in page coordinates, used to place the expand pill inside PageEdge. */
  readonly barOriginX: number;
  /** Collapsed pill's physical distance from the active edge (top or bottom) inside PageEdge. */
  readonly collapsedEdgeOffset: number;
  /** Slot origin in bar coordinates, used by side round buttons to slide toward the capsule. */
  readonly slotX: number;
  /** Slot top in bar coordinates, used to place the collapsed expand touch target. */
  readonly slotY: number;
  /** Resting slot width in points (0 before layout). */
  readonly slotWidth: number;
  /** Target mini pill rect in slot coordinates. */
  readonly mini: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  /** Full label center in slot coordinates (cy = 22). */
  readonly label: { readonly cx: number; readonly cy: number };
  /** Mini label center in slot coordinates and font scale ratio (mini / full). */
  readonly miniLabel: { readonly cx: number; readonly cy: number; readonly scale: number };
}

export const emptyCapsuleTarget: CapsuleTarget = {
  barOriginX: 0,
  collapsedEdgeOffset: 0,
  label: { cx: 0, cy: topBarExtent / 2 },
  mini: { height: 26, width: minPillWidth, x: 0, y: 0 },
  miniLabel: { cx: minPillWidth / 2, cy: topBarExtent / 2, scale: miniLabelScale },
  slotWidth: 0,
  slotX: 0,
  slotY: 0,
};

export function miniPillHeight(fontScale: number): number {
  const safeScale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
  return Math.max(
    26,
    Math.ceil(captionLineHeight * Math.min(safeScale, headerFontScaleLimit)) + pillPadVertical,
  );
}

export function miniPillWidth(input: {
  readonly labelWidth: number;
  readonly hasStandingDot: boolean;
  readonly columnWidth: number;
  /** Resting capsule slot width: caps the mini pill so collapsing never grows horizontally. */
  readonly slotWidth?: number;
}): number {
  const dot = input.hasStandingDot ? dotSize + dotGap : 0;
  const raw = 2 * pillPadHorizontal + dot + Math.max(0, input.labelWidth);
  const byColumn =
    input.columnWidth > 0
      ? Math.min(input.columnWidth - 2 * columnMargin, maxPillWidth)
      : maxPillWidth;
  const available =
    input.slotWidth !== undefined && input.slotWidth > 0
      ? Math.min(byColumn, input.slotWidth)
      : byColumn;
  const cap = Math.max(minPillWidth, available);
  return Math.max(minPillWidth, Math.min(cap, Math.ceil(raw)));
}

/**
 * Center of the mini label inside the mini pill rect (relative to `mini.x`).
 * Accounts for the optional 6pt standing dot + 6pt gap beside the label in LTR or RTL.
 */
export function miniLabelCenterX(miniWidth: number, hasStandingDot: boolean, rtl = false): number {
  if (!hasStandingDot) return miniWidth / 2;
  const shift = (dotSize + dotGap) / 2;
  return miniWidth / 2 + (rtl ? -shift : shift);
}

export function capsuleTarget(input: {
  readonly edge: "top" | "bottom";
  /** Slot rect in bar coordinates. */
  readonly slot: { readonly x: number; readonly y?: number; readonly width: number };
  /** Bar's x origin in page coordinates (PageEdge / TopBandRow left padding). */
  readonly barOriginX: number;
  /** Target centering column in page coordinates (usually [insets.left, pageWidth - insets.right]). */
  readonly column: { readonly left: number; readonly right: number };
  readonly restCenterFromEdge: number;
  readonly collapsedEdgeOffset: number;
  readonly miniWidth: number;
  readonly miniHeight: number;
  readonly labelCx: number;
  readonly miniLabelCx: number;
  readonly miniScale?: number;
}): CapsuleTarget {
  const cx = (input.column.left + input.column.right) / 2 - input.barOriginX - input.slot.x;
  const travel = input.restCenterFromEdge - (input.collapsedEdgeOffset + input.miniHeight / 2);
  const cy = topBarExtent / 2 + (input.edge === "bottom" ? travel : -travel);
  const mini = {
    height: input.miniHeight,
    width: input.miniWidth,
    x: cx - input.miniWidth / 2,
    y: cy - input.miniHeight / 2,
  };
  return {
    barOriginX: input.barOriginX,
    collapsedEdgeOffset: input.collapsedEdgeOffset,
    label: { cx: input.labelCx, cy: topBarExtent / 2 },
    mini,
    miniLabel: {
      cx: mini.x + input.miniLabelCx,
      cy,
      scale: input.miniScale ?? miniLabelScale,
    },
    slotWidth: input.slot.width,
    slotX: input.slot.x,
    slotY: input.slot.y ?? 0,
  };
}

/** Under Reduce Motion, geometry snaps at the dissolve midpoint while opacities stay continuous. */
export function collapseGeometry(progress: number, reduceMotion: boolean): number {
  "worklet";
  return reduceMotion ? (progress < 0.5 ? 0 : 1) : progress;
}

/** Per-frame plate rect in slot coordinates; linear interpolation keeps width monotonic. */
export function capsuleFrame(
  target: CapsuleTarget,
  progress: number,
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  "worklet";
  return {
    height: topBarExtent + (target.mini.height - topBarExtent) * progress,
    width: target.slotWidth + (target.mini.width - target.slotWidth) * progress,
    x: target.mini.x * progress,
    y: target.mini.y * progress,
  };
}

/** Normalizes progress across `[from, to]`, clamped to `[0, 1]`. */
export function phaseProgress(progress: number, from: number, to: number): number {
  "worklet";
  if (to <= from) return progress >= to ? 1 : 0;
  const t = (progress - from) / (to - from);
  return t < 0 ? 0 : t > 1 ? 1 : t;
}
