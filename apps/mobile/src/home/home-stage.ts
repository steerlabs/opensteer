import { useMemo } from "react";
import { useSafeAreaFrame } from "react-native-safe-area-context";
import { space } from "../theme.js";
import { useContentInsets } from "../ui/pane.js";
import { useLayout } from "../ui/screen.js";
import { useVerticalBar } from "../ui/vertical-bar.js";

/**
 * How Home's stage stands in its pane: the question, the line under it and the starters, above
 * the composer. Everything here is read from the pane's own frame and insets, never from which
 * phone it is, so Home beside a page, on a folding phone or on a tablet each get what their
 * width asks for.
 */
export interface HomeStage {
  /**
   * The reading column floats in its pane, clear of both gutters: the question, its line and
   * the starters are centred, as the web's Home is. A column that touches its gutters keeps a
   * strong leading edge instead, so the far side reads as the system's margin rather than ours.
   */
  readonly centered: boolean;
  /** The content's side padding, each side's own inset included. */
  readonly paddingLeft: number;
  readonly paddingRight: number;
}

/** Beside iOS's vertical bar, the gutter on the bar's side: the bar already sets the content apart. */
const barSideGutter = space[8];
/** And on the side away from it, so the column reads as centred between the screen's edge and the bar. */
const awaySideGutter = space[20];

export function useHomeStage(): HomeStage {
  const { width } = useSafeAreaFrame();
  const insets = useContentInsets();
  const { gutter, readingWidth } = useLayout();
  const verticalBar = useVerticalBar();
  const centered = width - insets.left - insets.right >= readingWidth + 2 * space[16];
  const barOnRight = insets.right > insets.left;
  const left = verticalBar ? (barOnRight ? awaySideGutter : barSideGutter) : gutter;
  const right = verticalBar ? (barOnRight ? barSideGutter : awaySideGutter) : gutter;
  return useMemo(
    () => ({
      centered,
      paddingLeft: left + insets.left,
      paddingRight: right + insets.right,
    }),
    [centered, insets.left, insets.right, left, right],
  );
}
