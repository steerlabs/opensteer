import { useMemo } from "react";
import { StyleSheet, type ViewStyle } from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";
import { deriveCenteredColumnMargin } from "../layout.js";
import { space } from "../theme.js";
import { deriveComposerBottomInset, useDuoBottomBarInset } from "../ui/native-layout.js";
import { useContentInsets } from "../ui/pane.js";
import { useLayout } from "../ui/screen.js";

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
  /** The column the row is drawn in. */
  readonly column: ViewStyle;
  /** The row's own width, inside its gutters, before any of it is kept for the tab dock. */
  readonly width: number;
}

/** The hairline rim every glass piece in the row is drawn with, as the composer's capsule is. */
export const bottomBarRim = StyleSheet.hairlineWidth;

/**
 * A resting field's height, rim included: 48 points inside its hairline rim, a 44-point control
 * with two points of glass around it, as the composer's capsule.
 */
export const bottomBarHeight = 48 + 2 * bottomBarRim;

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
  const bottom = deriveComposerBottomInset(insets.bottom, duoBottomBarInset);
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
      column: { alignSelf: "stretch", marginHorizontal: margin },
      gap: space[8],
      height: bottomBarHeight,
      left,
      margin,
      right,
      width: Math.max(0, columnWidth - 2 * gutter),
    }),
    [bottom, columnWidth, left, margin, right],
  );
}
