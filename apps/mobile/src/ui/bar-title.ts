import { useSafeAreaFrame } from "react-native-safe-area-context";
import { space, touchTarget } from "../theme.js";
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

/** The bar's room for a title and whatever trails it. */
export function useBarTitleRoom(): number {
  const { width } = useSafeAreaFrame();
  const insets = useContentInsets();
  return barTitleRoom(width - insets.left - insets.right);
}

/**
 * The room in a bar `width` wide once its edges and its one leading button
 * (the Menu, or Back) are taken, with the gaps around the title. With no
 * button, its place is still kept, as beside iPhone Duo's vertical bar.
 */
export function barTitleRoom(width: number): number {
  return width - 2 * barEdge - barItemWidth - 2 * barGap;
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
