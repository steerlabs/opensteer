import { useMemo } from "react";
import type { ViewStyle } from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";
import { deriveCenteredColumnMargin } from "../layout.js";
import { space } from "../theme.js";
import { deriveComposerBottomInset, useDuoBottomBarInset } from "../ui/native-layout.js";
import { useContentInsets, usePaneClearance } from "../ui/pane.js";
import { useLayout } from "../ui/screen.js";
import { bottomBarHeight, bottomBarRim } from "./bottom-bar-metrics.js";

export { bottomBarHeight, bottomBarRim };

/**
 * The one row at the foot of a root, where its own field (the composer on Home, Search tabs on
 * Tabs) and the tab dock stand side by side. Both roots and the dock read it from here, so the
 * field and the dock share a height, a baseline and gutters to the point, on every pane.
 *
 * The row keeps to the reading column: in a pane wider than that, it is centred within its
 * usable width, and the dock stands at the column's trailing end rather than the pane's.
 */
export interface BottomBar {
  /** A resting field's height, rim included, and the dock's. */
  readonly height: number;
  /** From the pane's bottom edge to the row's foot: clear of the home indicator, or UIKit's own bar inset. */
  readonly bottom: number;
  /** The gutter inside the column at the row's left end, the pane's inset on that side included. */
  readonly left: number;
  /** The gutter inside the column at its right end, likewise. */
  readonly right: number;
  /** Between a root's field and the dock beside it. */
  readonly gap: number;
  /** How far the column stands in from each side of a pane wider than it. */
  readonly margin: number;
  /** The column the row is drawn in. Layout decides its width, so it is right in the frame a pane turns. */
  readonly column: ViewStyle;
  /** The row's own width, inside its gutters, before any of it is kept for the tab dock. */
  readonly width: number;
}

/**
 * Tighter than the content's gutter: the bar floats over the page rather than sitting in its
 * column, and a floating thing that lines up with the text under it reads as part of it.
 */
const gutter = space[8];

export function useBottomBar(): BottomBar {
  const insets = useContentInsets();
  const duoBottomBarInset = useDuoBottomBarInset();
  const { width } = useSafeAreaFrame();
  const { readingWidth } = useLayout();
  // UIKit's own bar inset knows the home indicator, not what else is over this pane: with iPhone
  // Duo on its side, what it reserves in a corner can stand at the foot of the rail's own column.
  const bottom = Math.max(
    deriveComposerBottomInset(insets.bottom, duoBottomBarInset),
    usePaneClearance().bottom,
  );
  const left = gutter + insets.left;
  const right = gutter + insets.right;
  const usableWidth = Math.max(0, width - insets.left - insets.right);
  const margin = deriveCenteredColumnMargin({
    maxContentWidth: readingWidth,
    viewportWidth: usableWidth,
  });
  const columnWidth = readingWidth === null ? usableWidth : Math.min(usableWidth, readingWidth);
  return useMemo(
    () => ({
      bottom,
      column: {
        alignSelf: "center",
        width: "100%",
        maxWidth: readingWidth === null ? "100%" : readingWidth + insets.left + insets.right,
      },
      gap: space[8],
      height: bottomBarHeight,
      left,
      margin,
      right,
      width: Math.max(0, columnWidth - 2 * gutter),
    }),
    [bottom, columnWidth, insets.left, insets.right, left, margin, readingWidth, right],
  );
}
