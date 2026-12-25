import { useSafeAreaFrame } from "react-native-safe-area-context";
import { useBottomBar } from "../shell/bottom-bar.js";
import { useRailDock, type RailDock } from "../shell/rail-dock.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { useNativeLayoutMetrics } from "../ui/native-layout.js";
import { usePaneClearance } from "../ui/pane.js";
import { placeTopInset } from "./browser-viewport.js";

/** Where a place that draws its own bar (a page, a Mac app, a phone) stands in its pane. */
export interface PlaceLayout {
  /** From the pane's top to the place, below what covers it. */
  readonly top: number;
  /** From the pane's foot to the bar at rest: one baseline with `TabDock` and Home's composer. */
  readonly rest: number;
  /** The same now: the keyboard covers that room while it is up. */
  readonly foot: number;
  readonly keyboardUp: boolean;
  /** iPhone Duo's column beside the place, where its `PlaceRail` stands; null everywhere else. */
  readonly rail: RailDock | null;
}

/** `paneTop` is the pane's own top inset, as the place holds it. */
export function usePlaceLayout(paneTop: number): PlaceLayout {
  const top = placeTopInset(
    useSafeAreaFrame(),
    paneTop,
    usePaneClearance().top,
    useNativeLayoutMetrics(),
  );
  const { bottom: rest } = useBottomBar();
  const keyboardUp = useKeyboardVisible();
  return { foot: keyboardUp ? 0 : rest, keyboardUp, rail: useRailDock(), rest, top };
}
