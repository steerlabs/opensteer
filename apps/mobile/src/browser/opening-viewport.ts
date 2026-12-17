import { useMemo } from "react";
import type { ScaledSize } from "react-native";
import type { EdgeInsets } from "../layout.js";
import { useTopBand } from "../ui/pane.js";
import type { TopBand } from "../ui/top-band.js";

type WindowSize = Pick<ScaledSize, "width" | "height">;

/**
 * Size the first navigation for the resting page, even when the keyboard is up. Its bar floats
 * over it, so the page reaches the screen's foot and starts below only the status bar or the band
 * its head stands in. The page's measured stage takes over after mount, including any companion.
 */
export function openingViewport(frame: WindowSize, insets: EdgeInsets, band: TopBand) {
  return { width: frame.width - insets.left - insets.right, height: frame.height - band.under };
}

export function useOpeningViewport(frame: WindowSize, insets: EdgeInsets) {
  const band = useTopBand();
  return useMemo(() => openingViewport(frame, insets, band), [frame, insets, band]);
}
