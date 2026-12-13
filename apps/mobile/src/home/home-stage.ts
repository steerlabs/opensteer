import { useMemo } from "react";
import { space } from "../theme.js";
import { useContentInsets } from "../ui/pane.js";
import { useCenteredContentInsets, useLayout } from "../ui/screen.js";
import { useVerticalBar } from "../ui/vertical-bar.js";

/**
 * How Home's stage stands in its pane: the question, the line under it and the starters, above
 * the composer. Everything here is read from the pane's own frame and insets, never from which
 * phone it is, so Home beside a page, on a folding phone or on a tablet each get what their
 * width asks for.
 */
export interface HomeStage {
  /**
   * Wide panes (medium / split, such as unfolded iPhone Duo or iPad) centre the question,
   * its line and the starters, as the web's Home does. Compact phones keep a strong leading
   * edge instead.
   */
  readonly centered: boolean;
  /** The content's side padding, each side's own inset and any wide-pane centring margin included. */
  readonly paddingLeft: number;
  readonly paddingRight: number;
}

/** Beside iOS's vertical bar, the gutter on the bar's side: the bar already sets the content apart. */
const barSideGutter = space[8];
/** And on the side away from it, so the column reads as centred between the screen's edge and the bar. */
const awaySideGutter = space[20];

export function useHomeStage(): HomeStage {
  const insets = useContentInsets();
  const { gutter, kind } = useLayout();
  const verticalBar = useVerticalBar();
  const centered = kind !== "compact";
  const barOnRight = insets.right > insets.left;
  const left = verticalBar ? (barOnRight ? awaySideGutter : barSideGutter) : gutter;
  const right = verticalBar ? (barOnRight ? barSideGutter : awaySideGutter) : gutter;
  const { paddingLeft, paddingRight } = useCenteredContentInsets({ left, right });
  return useMemo(
    () => ({ centered, paddingLeft, paddingRight }),
    [centered, paddingLeft, paddingRight],
  );
}
