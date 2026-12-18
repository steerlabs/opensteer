import { useMemo } from "react";
import { I18nManager } from "react-native";
import { useNativeLayoutMetrics } from "../ui/native-layout.js";
import { useContentInsets } from "../ui/pane.js";
import { physicalSide } from "../ui/physical-edges.js";
import { bottomBarHeight, useBottomBar } from "./bottom-bar.js";
import { tabDockLength } from "./tab-dock-room.js";

export interface RailDockFrame {
  readonly bottom: number;
  readonly start?: number;
  readonly end?: number;
  readonly width: number;
  readonly height: number;
}

export interface RailDock {
  readonly side: "left" | "right";
  readonly frame: RailDockFrame;
}

/**
 * Computes the upright capsule frame at the foot of the vertical bar's column, as far from the
 * screen's edge as UIKit stands its own bar there (`inset`), so the two share one line.
 *
 * UIKit's vertical bar edge is physical (Swift maps leading/trailing through RTL),
 * so we convert physical `left`/`right` into explicit logical `start`/`end` for React Native
 * so Yoga's default RTL mirroring never flips it a second time.
 */
export function railDockFrame(input: {
  readonly side: "left" | "right";
  readonly column: number;
  readonly inset: number;
  readonly bottom: number;
  readonly rtl?: boolean;
}): RailDockFrame | null {
  const width = bottomBarHeight;
  const height = tabDockLength;
  if (!Number.isFinite(input.inset) || input.inset < 0 || input.column < input.inset + width)
    return null;
  return {
    bottom: input.bottom,
    height,
    width,
    ...physicalSide(input.side, input.inset, input.rtl === true),
  };
}

/**
 * Where an upright capsule stands in iPhone Duo's vertical-bar gutter (cover screen),
 * sharing the exact thumb spot as `TabDock` on Home and Tabs; null on every other screen.
 */
export function useRailDock(): RailDock | null {
  const metrics = useNativeLayoutMetrics();
  const insets = useContentInsets();
  const bar = useBottomBar();
  const side: "left" | "right" | null =
    metrics !== null && metrics.verticalBarEdge !== "none" ? metrics.verticalBarEdge : null;
  const rtl = I18nManager?.isRTL === true;
  const column = side === "right" ? insets.right : side === "left" ? insets.left : 0;
  const inset = metrics?.verticalBarInset;
  return useMemo(() => {
    if (side === null || inset === undefined) return null;
    const frame = railDockFrame({ bottom: bar.bottom, column, inset, rtl, side });
    return frame === null ? null : { frame, side };
  }, [bar.bottom, column, inset, rtl, side]);
}
