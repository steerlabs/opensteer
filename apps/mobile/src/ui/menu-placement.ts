/**
 * Where an in-window menu stands beside the view that opened it, in the overlay's coordinates.
 *
 * Android's own dropdown places itself, but it is a window of its own and takes the keyboard's
 * focus; a menu opened from a field being typed in is drawn in the app's window instead
 * (`overlay-portal.tsx`), and these say where.
 */

export interface MenuHorizontalPlacement {
  readonly left: number;
  readonly width: number;
}

/**
 * The menu's left edge and width: aligned to the anchor's start when the anchor is on the left
 * half of the screen, to its end on the right half, and never closer to an edge than `margin`.
 */
export function deriveMenuHorizontalPlacement(input: {
  readonly anchorX: number;
  readonly anchorWidth: number;
  readonly overlayWidth: number;
  readonly desiredWidth: number;
  readonly margin: number;
}): MenuHorizontalPlacement {
  const center = input.anchorX + input.anchorWidth / 2;
  const width = Math.min(input.desiredWidth, Math.max(0, input.overlayWidth - 2 * input.margin));
  const preferredLeft =
    center <= input.overlayWidth / 2 ? input.anchorX : input.anchorX + input.anchorWidth - width;
  const left = Math.min(
    Math.max(preferredLeft, input.margin),
    input.overlayWidth - width - input.margin,
  );
  return { left, width };
}

/** `top` from the overlay's top edge, or `bottom` up from its bottom edge, and the most it may grow. */
export type MenuVerticalPlacement =
  | { readonly maxHeight: number; readonly top: number }
  | { readonly maxHeight: number; readonly bottom: number };

/** The tallest a menu grows before it scrolls. */
export const menuMaxHeight = 480;
/** Below the anchor whenever this much room is there, even if there is more above. */
const roomyBelow = 280;

/**
 * How much of the overlay's bottom edge the soft keyboard actually covers.
 *
 * In an edge-to-edge window, the overlay fills the full screen behind the IME, so the covered
 * strip is `overlayBottom - keyboardTop`. In a resized window (such as React Native's Android
 * `Modal`, which uses `SOFT_INPUT_ADJUST_RESIZE`), the window and its overlay have already shrunk
 * above the keyboard, so overlap is `0` rather than double-subtracting `keyboardHeight`.
 */
export function deriveOverlayKeyboardInset(input: {
  readonly keyboardHeight: number;
  /** Top edge of the keyboard in screen/window coordinates (`Keyboard.metrics()?.screenY`). */
  readonly keyboardScreenY?: number | undefined;
  readonly overlayHeight: number;
  readonly overlayY: number;
  readonly windowHeight: number;
}): number {
  if (input.keyboardHeight <= 0) return 0;
  const keyboardTop =
    input.keyboardScreenY !== undefined && input.keyboardScreenY > 0
      ? input.keyboardScreenY
      : input.windowHeight - input.keyboardHeight;
  const overlayBottom = input.overlayY + input.overlayHeight;
  return Math.max(0, Math.min(input.overlayHeight, overlayBottom - keyboardTop));
}

/**
 * Below the anchor or above it, whichever has the room, and always inside the band between the
 * top margin (the status bar's clearance) and `margin` above the keyboard: an anchor scrolled
 * under the status bar opens below it from the band's top, and one the keyboard covers opens
 * from the keyboard's top. Where neither side holds even `minHeight` — an anchor nearly as tall
 * as the screen — the menu overlaps it. `maxHeight` is never negative.
 */
export function deriveMenuVerticalPlacement(input: {
  readonly anchorY: number;
  readonly anchorHeight: number;
  readonly overlayHeight: number;
  /** The keyboard's height while it is up, else 0. */
  readonly keyboardInset: number;
  readonly gap: number;
  readonly margin: number;
  /** Clearance from the overlay's top edge (defaults to `margin`; includes status bar on edge-to-edge). */
  readonly topMargin?: number;
  readonly minHeight: number;
}): MenuVerticalPlacement {
  const topMargin = input.topMargin ?? input.margin;
  // The lowest a menu's bottom edge may come: `margin` clear of the keyboard, or of the bottom.
  const lowest = input.overlayHeight - input.keyboardInset - input.margin;
  // Opening down, its top edge: below the anchor, but never over the status bar.
  const downTop = Math.max(topMargin, input.anchorY + input.anchorHeight + input.gap);
  const spaceBelow = lowest - downTop;
  // Opening up, its bottom edge: above the anchor, but never over the keyboard.
  const upBottom = Math.min(lowest, input.anchorY - input.gap);
  const spaceAbove = upBottom - topMargin;
  const opensDown = spaceBelow >= roomyBelow || spaceBelow >= spaceAbove;
  const room = opensDown ? spaceBelow : spaceAbove;
  if (room < input.minHeight) {
    const top = Math.max(topMargin, Math.min(input.anchorY, lowest - input.minHeight));
    return { maxHeight: clampHeight(lowest - top), top };
  }
  const maxHeight = clampHeight(room);
  return opensDown
    ? { maxHeight, top: downTop }
    : { maxHeight, bottom: input.overlayHeight - upBottom };
}

function clampHeight(room: number): number {
  return Math.max(0, Math.min(room, menuMaxHeight));
}
