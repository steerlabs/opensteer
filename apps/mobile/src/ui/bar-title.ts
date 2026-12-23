import { Platform } from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";
import { space, touchTarget } from "../theme.js";
import { useVoiceAction } from "../voice/use-voice-action.js";
import { useNativeLayoutMetrics } from "./native-layout.js";
import { useContentInsets } from "./pane.js";

/** One bar button: Back, Menu or Ask. */
export const barItemWidth = touchTarget;

/** How far Liquid Glass draws a custom bar item's capsule outside its view. */
export const barGlassInset = space[8];

/**
 * The widest a custom bar title can be beside the bar's own items, given
 * `trailing`, the width of everything after it. A native bar keeps a title
 * view at the size it reports and never shrinks it, so a wider one is drawn
 * under the items or pushed off the screen.
 */
export function useBarTitleWidth(trailing: number): number {
  return barTitleWidth(useBarTitleRoom(), trailing);
}

/** The bar's room for a title and whatever trails it, after Menu or Back and iOS's Talk beside it. */
export function useBarTitleRoom(): number {
  const { width } = useSafeAreaFrame();
  const insets = useContentInsets();
  const metrics = useNativeLayoutMetrics();
  const verticalBar = (metrics?.verticalBarEdge ?? "none") !== "none";
  const voice = useVoiceAction();
  const talk = Platform.OS === "ios" && voice !== null ? barItemWidth : 0;
  return barTitleRoom(width - insets.left - insets.right - talk, !verticalBar);
}

/**
 * The room in a bar `width` wide once its edges and (on horizontal-bar devices)
 * its one leading button (the Menu, or Back) are taken, with the gaps around the
 * title. On iPhone Duo the vertical bar holds Back/Menu, leaving the full row.
 */
export function barTitleRoom(width: number, hasLeadingButton = true): number {
  return hasLeadingButton ? width - 2 * barEdge - barItemWidth - 2 * barGap : width - 2 * barEdge;
}

export function barTitleWidth(room: number, trailing: number): number {
  return Math.max(barItemWidth * 2, Math.min(room - trailing, widest));
}

/** Where a bar's first and last items stand from its sides. */
export const barEdge = space[16];
/** The space between a bar's items. */
export const barGap = space[12];
// Past this a title is read as a sentence, not a name.
const widest = 360;
