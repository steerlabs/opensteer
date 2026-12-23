import type { ReservedRegion } from "react-native-reserved-regions";
import { space } from "./theme.js";
import type { TopBand } from "./ui/top-band.js";

/**
 * What a pane's width means for its content:
 * - `compact`: phone / narrow pane with 16pt gutters and unbounded reading width on iOS.
 * - `medium`: unfolded portrait foldable / small tablet (`>= 600pt`, e.g. iPhone Duo's
 *   inner screen) with 20pt gutters and wide reading measure.
 * - `split`: wide tablet pane (`>= 720pt`) with 24pt gutters and wide reading measure.
 *
 * It is asked of the pane a screen is drawn in, never of the window, because the window's
 * width is shared with a sidebar or a page.
 */
export type LayoutKind = "compact" | "medium" | "split";

export interface Layout {
  /** The side padding a screen's content sits inside. */
  readonly gutter: number;
  readonly kind: LayoutKind;
  /**
   * The width a column of content is allowed to reach before extra space becomes
   * centred side margins, or `null` when content runs to the pane's gutters.
   */
  readonly readingWidth: number | null;
}

export interface LayoutOptions {
  /** The pane's horizontal safe-area / reserved-region insets, subtracted before classifying width. */
  readonly insets?: Pick<EdgeInsets, "left" | "right">;
  /** Platform OS (`Platform.OS`). Defaults to `"ios"`. */
  readonly platform?: string;
}

const mediumMinimumWidth = 600;
const splitMinimumWidth = 720;
const splitMinimumHeight = 600;

/** Wide reading max width on iOS (unfolded iPhone Duo, iPad). */
export const chatContentMaxWidth = 960;
/** Reading max width on Android for wide foldables and keyboard-open split views. */
export const androidReadingMaxWidth = 640;

export function deriveLayout(width: number, height: number, options?: LayoutOptions): Layout {
  const usableWidth = Math.max(
    0,
    width - (options?.insets?.left ?? 0) - (options?.insets?.right ?? 0),
  );
  const kind: LayoutKind =
    height < splitMinimumHeight || usableWidth < mediumMinimumWidth
      ? "compact"
      : usableWidth >= splitMinimumWidth
        ? "split"
        : "medium";
  const gutter = kind === "split" ? space[24] : kind === "medium" ? space[20] : space[16];
  const readingWidth =
    options?.platform === "android"
      ? androidReadingMaxWidth
      : kind === "compact"
        ? null
        : chatContentMaxWidth;
  return { gutter, kind, readingWidth };
}

/**
 * Extra horizontal margin on each side of a centred column inside `viewportWidth`
 * (the pane's usable width after side insets). Zero when unbounded or when the
 * pane is no wider than `maxContentWidth`.
 */
export function deriveCenteredColumnMargin(input: {
  readonly viewportWidth: number;
  readonly maxContentWidth: number | null;
}): number {
  const viewportWidth = Number.isFinite(input.viewportWidth) ? Math.max(0, input.viewportWidth) : 0;
  if (
    input.maxContentWidth === null ||
    !Number.isFinite(input.maxContentWidth) ||
    input.maxContentWidth <= 0
  ) {
    return 0;
  }
  return Math.max(0, (viewportWidth - input.maxContentWidth) / 2);
}

/**
 * Horizontal padding on each side of a centred reading column inside a pane's
 * usable width. Below `maxContentWidth` (or when null), content runs to
 * `minimumPadding`; past it, excess room splits evenly onto both sides so
 * gutters and asymmetric insets never shrink or skew the column.
 */
export function deriveCenteredContentHorizontalPadding(input: {
  readonly viewportWidth: number;
  readonly maxContentWidth: number | null;
  readonly minimumPadding: number;
}): number {
  const minimumPadding = Number.isFinite(input.minimumPadding)
    ? Math.max(0, input.minimumPadding)
    : 0;
  return minimumPadding + deriveCenteredColumnMargin(input);
}

export interface Size {
  readonly height: number;
  readonly width: number;
}

export interface Rect extends Size {
  readonly x: number;
  readonly y: number;
}

export interface EdgeInsets {
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
}

export const noInsets: EdgeInsets = { bottom: 0, left: 0, right: 0, top: 0 };

/**
 * How far down the vertical bar's column its status items reach. UIKit stands them at its head,
 * over whatever is on the screen, and the screen's own bar items, Menu first, under them.
 */
export const verticalBarHead = 172;

/*
 * Pane sizes. A conversation needs room for a readable line and its composer's
 * controls; it grows with the reader's text size, because squeezing large text
 * into a second column is worse than keeping one. The sidebar is a list of
 * titles and stops needing width long before a conversation does.
 */
const sidebarWidth = 320;
const sidebarMinimum = 260;
// Beside a fold the sidebar takes the whole leading side; past this it is not a
// sidebar any more but half of a screen spent on a list.
const sidebarMaximum = 560;
// A list beside a conversation needs some height to be worth reading.
const columnMinimumHeight = 480;
const conversationWidth = 360;
const conversationMaximumWidth = 480;
const pageMinimumWidth = 320;
const pageMinimumHeight = 220;
const pairMinimumHeight = 360;
const tabletopConversationHeight = 260;
// Entering an arrangement needs this much more room than staying in it, so a
// width hovering on a threshold does not flip it every frame.
const hysteresis = 32;

const scaled = (base: number, fontScale: number) => base * Math.max(fontScale, 1);

function usable(size: Size): boolean {
  return (
    Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0
  );
}

/**
 * The surface's reserved regions as layout reads them. Frames are not clipped
 * by the platform, so each is clipped to the surface here, and one wholly
 * outside it is gone. A division is a fold only when it crosses the whole
 * surface; a shorter one cannot divide it and is treated as an obstruction.
 */
export function surfaceRegions(bounds: Size, regions: readonly ReservedRegion[]) {
  const vertical: Rect[] = [];
  const horizontal: Rect[] = [];
  const occlusions: Rect[] = [];
  for (const region of regions) {
    const x = Math.max(0, region.frame.x);
    const y = Math.max(0, region.frame.y);
    const right = Math.min(bounds.width, region.frame.x + region.frame.width);
    const bottom = Math.min(bounds.height, region.frame.y + region.frame.height);
    // Outside the surface. A division may be a line with no width of its own.
    if (right < x || bottom < y) continue;
    const rect = { height: bottom - y, width: right - x, x, y };
    if (region.kind === "division" && rect.height >= bounds.height - 1 && rect.width < bounds.width)
      vertical.push(rect);
    else if (
      region.kind === "division" &&
      rect.width >= bounds.width - 1 &&
      rect.height < bounds.height
    )
      horizontal.push(rect);
    else if (rect.width > 0 && rect.height > 0) occlusions.push(rect);
  }
  return { horizontal, occlusions, vertical };
}

/** An interval along one axis, in the surface's physical coordinates. */
interface Span {
  readonly end: number;
  readonly start: number;
}

const length = (span: Span) => span.end - span.start;

/**
 * What the folds along one axis leave free: the intervals between them. UIKit
 * reports every division as not occluding and still asks for content to stay
 * off it, so a division's frame is its reserved margin whether or not anything
 * under it would be hidden: no pane is ever placed across one. Every fold is
 * honoured this way, the ones a split is aligned to and the ones it is not.
 */
function freeSpans(total: number, folds: readonly Span[]): Span[] {
  const spans: Span[] = [];
  let start = 0;
  for (const fold of [...folds].sort((a, b) => a.start - b.start)) {
    if (fold.start > start) spans.push({ end: fold.start, start });
    start = Math.max(start, fold.end);
  }
  if (total > start) spans.push({ end: total, start });
  return spans.length > 0 ? spans : [{ end: total, start: 0 }];
}

/** The longest span; of equals, the leading one in reading order. */
function longest(spans: readonly Span[], reversed: boolean): Span {
  const ordered = reversed ? [...spans].reverse() : spans;
  return ordered.reduce((best, span) => (length(span) > length(best) ? span : best));
}

/** A span's length less the safe-area inset at whichever surface edge it touches. */
function room(span: Span, total: number, before: number, after: number): number {
  return length(span) - (span.start <= 0 ? before : 0) - (span.end >= total ? after : 0);
}

const rectOf = (x: Span, y: Span): Rect => ({
  height: length(y),
  width: length(x),
  x: x.start,
  y: y.start,
});

/**
 * Of adjacent spans in reading order, the pair that both fit, balanced by the
 * larger smaller side. Never the first fold reported, never one assumed at the
 * middle of the surface.
 */
function bestNeighbours(
  ordered: readonly Span[],
  fits: (leading: Span, trailing: Span) => boolean,
  size: (leading: Span, trailing: Span) => number,
): { readonly leading: Span; readonly trailing: Span } | null {
  let best: { leading: Span; trailing: Span } | null = null;
  let bestSize = -1;
  for (let index = 0; index + 1 < ordered.length; index += 1) {
    const leading = ordered[index]!;
    const trailing = ordered[index + 1]!;
    if (!fits(leading, trailing)) continue;
    const next = size(leading, trailing);
    if (next > bestSize) {
      best = { leading, trailing };
      bestSize = next;
    }
  }
  return best;
}

/** The empty distance between two neighbouring spans. */
const between = (a: Span, b: Span) => Math.max(a.start, b.start) - Math.min(a.end, b.end);

/**
 * Where a rect sits inside its surface, as the space left at each side in
 * reading order: what a container pads, or a pane takes as its margins, to put
 * its content exactly there in either direction.
 */
export function edgesAround(
  bounds: Size,
  rect: Rect,
  rtl: boolean,
): { readonly bottom: number; readonly end: number; readonly start: number; readonly top: number } {
  const left = rect.x;
  const right = bounds.width - rect.x - rect.width;
  return {
    bottom: bounds.height - rect.y - rect.height,
    end: rtl ? left : right,
    start: rtl ? right : left,
    top: rect.y,
  };
}

/**
 * How far a pane's content has to keep from its edges to stay off the
 * obstructions over it. An obstruction touching an edge clears from that edge;
 * one inside the pane clears from whichever edge is nearest, so nothing
 * interactive is ever drawn under it, at the cost of the least room.
 */
export function occlusionClearance(pane: Rect, occlusions: readonly Rect[]): EdgeInsets {
  let top = 0;
  let right = 0;
  let bottom = 0;
  let left = 0;
  for (const occlusion of occlusions) {
    const x = Math.max(pane.x, occlusion.x) - pane.x;
    const y = Math.max(pane.y, occlusion.y) - pane.y;
    const endX = Math.min(pane.x + pane.width, occlusion.x + occlusion.width) - pane.x;
    const endY = Math.min(pane.y + pane.height, occlusion.y + occlusion.height) - pane.y;
    if (endX <= x || endY <= y) continue;
    const ways = [
      { edge: "top", touches: y <= 0, value: endY },
      { edge: "bottom", touches: endY >= pane.height, value: pane.height - y },
      { edge: "left", touches: x <= 0, value: endX },
      { edge: "right", touches: endX >= pane.width, value: pane.width - x },
    ] as const;
    const touching = ways.filter((way) => way.touches);
    const candidates = touching.length > 0 ? touching : ways;
    const way = candidates.reduce((least, next) => (next.value < least.value ? next : least));
    if (way.edge === "top") top = Math.max(top, way.value);
    else if (way.edge === "bottom") bottom = Math.max(bottom, way.value);
    else if (way.edge === "left") left = Math.max(left, way.value);
    else right = Math.max(right, way.value);
  }
  return top === 0 && right === 0 && bottom === 0 && left === 0
    ? noInsets
    : { bottom, left, right, top };
}

/** How much of the home indicator's zone a row must stay out of to take a tap. */
const homeIndicatorClearance = 20;

/**
 * How far a control along the bottom edge keeps off the screen's foot: iOS's
 * inset is mostly empty around a thin indicator (20pt clears it); Android's
 * holds whatever its navigation bar draws, so all of it stays.
 */
export function tapFloor(bottomInset: number, ios: boolean): number {
  return ios ? Math.min(bottomInset, homeIndicatorClearance) : bottomInset;
}

/**
 * Where the sidebar's head starts. In iPhone Duo's top band it lines up with
 * UIKit's band row, which stands beside the status items and anything the
 * surface reserves there: the band is derived with the pane's clearance and
 * leaves the band when an obstruction reaches past it (`deriveTopBand`), so
 * the head takes the band's sides exactly when it takes the band's row.
 * Everywhere else it clears the status bar or the screen's corner, and drops
 * below any reported obstruction.
 */
export function sidebarTop(band: Pick<TopBand, "inBand" | "rowTop">, clearance: number): number {
  return band.inBand ? band.rowTop : Math.max(band.rowTop, space[8], clearance);
}

/**
 * How far the sidebar's foot stays off the bottom edge. iOS's inset is mostly
 * empty around a thin indicator; Android's holds whatever its navigation bar
 * draws, so all of it stays.
 */
export function sidebarBottom(inset: number, clearance: number, ios: boolean): number {
  return Math.max(tapFloor(inset, ios), clearance, space[8]);
}

export type SidebarArrangement =
  | { readonly mode: "drawer" }
  | {
      readonly mode: "column";
      /** Empty space between the column and the stack: a fold's reserved width. */
      readonly gap: number;
      readonly width: number;
    };

export interface ShellInput {
  /**
   * A page is in front. It takes the sidebar's side, for itself and its
   * occupant's Thread, and arranges the two around the folds itself, so it is
   * handed the whole surface: never three panes.
   */
  readonly page: boolean;
  /** The shell's own measured surface, in its provider's points. */
  readonly bounds: Size;
  readonly fontScale: number;
  /** The shell surface's own safe area: what a pane at each edge cannot use. */
  readonly insets: EdgeInsets;
  readonly previous: SidebarArrangement;
  /** The shell's provider has measured its regions, even as none. */
  readonly ready: boolean;
  readonly regions: readonly ReservedRegion[];
  readonly rtl: boolean;
}

export interface ShellArrangement {
  /** Where the stack is drawn, in the shell's coordinates; off every fold. */
  readonly content: Rect;
  readonly contentClearance: EdgeInsets;
  readonly sidebar: SidebarArrangement;
  readonly sidebarClearance: EdgeInsets;
  readonly sidebarRect: Rect | null;
  /** How wide the drawer may open from the leading edge before reaching a fold. */
  readonly leadingRoom: number;
}

/**
 * The shell's arrangement: the sidebar docked as a column beside the stack
 * wherever the surface has room for both, or a drawer over it, and exactly
 * where each is drawn. Room alone decides, except that a page in front takes
 * the sidebar's side. Until the surface is measured the drawer stays: a column
 * drawn before a fold is known could straddle it. Whatever is chosen stays off
 * every fold: a single pane takes the largest span the folds leave, not the
 * whole surface — except a page, whose pair surface keeps itself off the folds
 * it cannot use and is handed the ones it can.
 */
export function deriveShell(input: ShellInput): ShellArrangement {
  const { bounds, fontScale, insets, previous, rtl } = input;
  if (!usable(bounds))
    return {
      content: { height: 0, width: 0, x: 0, y: 0 },
      contentClearance: noInsets,
      sidebar: previous,
      sidebarClearance: noInsets,
      sidebarRect: null,
      leadingRoom: 0,
    };
  const regions = surfaceRegions(bounds, input.regions);
  const xs = freeSpans(
    bounds.width,
    regions.vertical.map((rect) => ({ end: rect.x + rect.width, start: rect.x })),
  );
  const band = longest(
    freeSpans(
      bounds.height,
      regions.horizontal.map((rect) => ({ end: rect.y + rect.height, start: rect.y })),
    ),
    false,
  );
  // A page arranges itself and its occupant's Thread around the folds —
  // tabletop at a horizontal one, side by side at a vertical one — in its own
  // surface, which must contain them to see them.
  const columns = input.page ? null : shellColumns();
  const sidebarRect =
    columns === null || columns.sidebar === null ? null : rectOf(columns.sidebar, band);
  const content =
    columns === null
      ? { height: bounds.height, width: bounds.width, x: 0, y: 0 }
      : rectOf(columns.content, band);
  const leading = rtl ? xs[xs.length - 1]! : xs[0]!;
  return {
    content,
    contentClearance: occlusionClearance(content, regions.occlusions),
    leadingRoom: rtl ? bounds.width - leading.start : leading.end,
    sidebar:
      columns === null || columns.sidebar === null
        ? { mode: "drawer" }
        : {
            gap: between(columns.sidebar, columns.content),
            mode: "column",
            width: length(columns.sidebar),
          },
    sidebarClearance:
      sidebarRect === null ? noInsets : occlusionClearance(sidebarRect, regions.occlusions),
    sidebarRect,
  };

  function shellColumns(): { readonly content: Span; readonly sidebar: Span | null } {
    const drawer = { content: longest(xs, rtl), sidebar: null };
    if (!input.ready) return drawer;
    if (length(band) < columnMinimumHeight) return drawer;
    const entering = previous.mode !== "column";
    const conversation = scaled(conversationWidth, fontScale) + (entering ? hysteresis : 0);
    const fits = (span: Span) =>
      room(span, bounds.width, insets.left, insets.right) >= conversation;
    if (xs.length > 1) {
      // The list and the conversation each keep to their own spans between
      // folds; when no neighbouring pair holds both, the sidebar is a drawer.
      const split = bestNeighbours(
        rtl ? [...xs].reverse() : xs,
        (list, rest) =>
          length(list) >= sidebarMinimum && length(list) <= sidebarMaximum && fits(rest),
        (list, rest) => Math.min(length(list), length(rest)),
      );
      return split === null ? drawer : { content: split.trailing, sidebar: split.leading };
    }
    const whole = xs[0]!;
    const sidebar = rtl
      ? { end: whole.end, start: whole.end - sidebarWidth }
      : { end: whole.start + sidebarWidth, start: whole.start };
    const rest = rtl
      ? { end: sidebar.start, start: whole.start }
      : { end: whole.end, start: sidebar.end };
    return fits(rest) ? { content: rest, sidebar } : drawer;
  }
}

export type PagePair =
  | { readonly mode: "stacked" }
  | { readonly mode: "side"; readonly gap: number; readonly pageWidth: number }
  | { readonly mode: "tabletop"; readonly gap: number; readonly pageHeight: number };

export interface PairInput {
  readonly bounds: Size;
  readonly fontScale: number;
  /** The pair's own safe area: what a pane at each edge cannot use. */
  readonly insets: EdgeInsets;
  readonly previous: PagePair;
  readonly ready: boolean;
  readonly regions: readonly ReservedRegion[];
  readonly rtl: boolean;
}

/**
 * A page beside its occupant's own Thread, or above it across a horizontal
 * fold; compact shows the page alone. The pair stays off every fold it is not
 * split at. Tabletop needs a fold the system reports and both halves useful;
 * it is never inferred from the shape of the window.
 */
export function derivePagePair(input: PairInput): {
  /** Where the page goes with nothing beside it: off every fold, on the largest span. */
  readonly alone: Rect;
  readonly pair: PagePair;
  readonly region: Rect;
} {
  const { bounds, fontScale, insets, previous, rtl } = input;
  const whole = { height: bounds.height, width: bounds.width, x: 0, y: 0 };
  if (!usable(bounds)) return { alone: whole, pair: previous, region: whole };
  const stacked = { mode: "stacked" } as const;
  if (!input.ready) return { alone: whole, pair: stacked, region: whole };
  const regions = surfaceRegions(bounds, input.regions);
  const xs = freeSpans(
    bounds.width,
    regions.vertical.map((rect) => ({ end: rect.x + rect.width, start: rect.x })),
  );
  const ys = freeSpans(
    bounds.height,
    regions.horizontal.map((rect) => ({ end: rect.y + rect.height, start: rect.y })),
  );
  const conversation = scaled(conversationWidth, fontScale);
  const tall = longest(ys, false);
  const alone = rectOf(longest(xs, rtl), tall);

  if (ys.length > 1) {
    const needed =
      scaled(tabletopConversationHeight, fontScale) +
      (previous.mode === "tabletop" ? 0 : hysteresis);
    const fold = bestNeighbours(
      ys,
      (top, bottom) =>
        length(top) >= pageMinimumHeight &&
        room(bottom, bounds.height, insets.top, insets.bottom) >= needed,
      (top, bottom) => Math.min(length(top), length(bottom)),
    );
    if (fold !== null) {
      const across = longest(xs, rtl);
      return {
        alone,
        pair: {
          gap: between(fold.leading, fold.trailing),
          mode: "tabletop",
          pageHeight: length(fold.leading),
        },
        region: rectOf(across, { end: fold.trailing.end, start: fold.leading.start }),
      };
    }
  }

  const stackedRegion = { alone, pair: stacked, region: alone };
  if (length(tall) < pairMinimumHeight) return stackedRegion;
  const entering = previous.mode !== "side";
  const conversationNeeded = conversation + (entering ? hysteresis : 0);
  const fits = (span: Span) =>
    room(span, bounds.width, insets.left, insets.right) >= conversationNeeded;
  if (xs.length > 1) {
    const split = bestNeighbours(
      rtl ? [...xs].reverse() : xs,
      (page, rest) => length(page) >= pageMinimumWidth && fits(rest),
      (page, rest) => Math.min(length(page), length(rest)),
    );
    if (split === null) return stackedRegion;
    const start = Math.min(split.leading.start, split.trailing.start);
    const end = Math.max(split.leading.end, split.trailing.end);
    return {
      alone,
      pair: {
        gap: between(split.leading, split.trailing),
        mode: "side",
        pageWidth: length(split.leading),
      },
      region: rectOf({ end, start }, tall),
    };
  }
  const span = xs[0]!;
  const free = room(span, bounds.width, insets.left, insets.right);
  if (free < pageMinimumWidth + conversationNeeded) return stackedRegion;
  // The conversation's share is of the room it can use; the inset at its own
  // edge (the vertical bar, a notch) comes on top, or it would eat the share.
  const conversationEdge = rtl
    ? span.start <= 0
      ? insets.left
      : 0
    : span.end >= bounds.width
      ? insets.right
      : 0;
  const conversationShare =
    Math.min(Math.max(free * 0.4, conversation), scaled(conversationMaximumWidth, fontScale)) +
    conversationEdge;
  return {
    alone,
    pair: { gap: 0, mode: "side", pageWidth: Math.round(length(span) - conversationShare) },
    region: rectOf(span, tall),
  };
}
