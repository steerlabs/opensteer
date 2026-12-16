import { useMemo } from "react";
import type { ScaledSize } from "react-native";
import type { EdgeInsets } from "../layout.js";
import { bottomToolbarHeight } from "../shell/bottom-bar-metrics.js";
import { deriveComposerBottomInset, useDuoBottomBarInset } from "../ui/native-layout.js";
import { useTopBand } from "../ui/pane.js";
import { topRowRegion, type TopBand } from "../ui/top-band.js";
import { regularWidth } from "./browser-viewport.js";
import { headBarGap } from "./toolbar-model.js";

type WindowSize = Pick<ScaledSize, "width" | "height">;

/** Size the first navigation for the resting page, even when the keyboard is up.
 * The page's measured stage takes over after mount, including any companion or banner. */
export function openingViewport(
  frame: WindowSize,
  insets: EdgeInsets,
  band: TopBand,
  nativeBottom: number | null,
) {
  const width = frame.width - insets.left - insets.right;
  const bottom = deriveComposerBottomInset(insets.bottom, nativeBottom);
  const chrome =
    width >= regularWidth ? topRowRegion(band, headBarGap) : band.under + bottomToolbarHeight;
  return { width, height: frame.height - bottom - chrome };
}

export function useOpeningViewport(frame: WindowSize, insets: EdgeInsets) {
  const band = useTopBand();
  const bottom = useDuoBottomBarInset();
  return useMemo(() => openingViewport(frame, insets, band, bottom), [frame, insets, band, bottom]);
}
