import { useMemo, type ReactNode } from "react";
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";
import { deriveCenteredColumnMargin, deriveLayout, type Layout } from "../layout.js";
import { color } from "../theme.js";
import { useContentInsets } from "./pane.js";

/**
 * The ground every screen stands on: the product's near-black, the insets its
 * pane keeps clear, and the gutter its pane's width asks for.
 *
 * A screen either lets this component keep its content inside the insets,
 * or it reaches every edge itself. The second is for a screen whose content
 * scrolls: a list runs under the home indicator and pads its own end, and a
 * composer docks against the bottom edge and takes that inset once, where it
 * sits. Padding the bottom here as well would leave a dead band under both.
 */
export function Screen(props: {
  readonly children: ReactNode;
  /** Set when the screen reaches every edge and pads its own content. */
  readonly edgeToEdge?: boolean;
  /** A touch or a focus event that bubbles up to the screen. */
  readonly onInteractionStart?: (() => void) | undefined;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const layout = useLayout();
  const insets = useContentInsets();
  return (
    <View
      onFocus={props.onInteractionStart}
      onTouchStart={props.onInteractionStart}
      style={[
        styles.screen,
        props.edgeToEdge === true
          ? null
          : {
              paddingBottom: insets.bottom,
              paddingLeft: layout.gutter + insets.left,
              paddingRight: layout.gutter + insets.right,
            },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

/** Side padding that matches `Screen`'s, for content inside an edge-to-edge list. */
export function useGutter(): number {
  return useLayout().gutter;
}

/**
 * Horizontal padding for a scrolling list or edge-to-edge body inside a pane:
 * the gutter (or caller's side gutter) plus any centring margin once the pane's
 * usable width exceeds `readingWidth`, plus each side's own safe-area/clearance
 * inset. Keeping centring as padding lets scroll views stay full-width and keeps
 * gutters and asymmetric insets (such as iPhone Duo's vertical bar) outside the
 * reading measure instead of shrinking or skewing it.
 */
export function useCenteredContentInsets(options?: {
  readonly left?: number;
  readonly right?: number;
}): {
  readonly paddingLeft: number;
  readonly paddingRight: number;
} {
  const { width } = useSafeAreaFrame();
  const insets = useContentInsets();
  const { gutter, readingWidth } = useLayout();
  const usableWidth = Math.max(0, width - insets.left - insets.right);
  const margin = deriveCenteredColumnMargin({
    maxContentWidth: readingWidth,
    viewportWidth: usableWidth,
  });
  const paddingLeft = margin + (options?.left ?? gutter) + insets.left;
  const paddingRight = margin + (options?.right ?? gutter) + insets.right;
  return useMemo(() => ({ paddingLeft, paddingRight }), [paddingLeft, paddingRight]);
}

/**
 * The padding a scrolling list's content takes inside an edge-to-edge screen:
 * centred horizontal padding (gutter, wide-pane margin, and each side's inset)
 * and the bottom inset plus a rest, so the last row clears the home indicator
 * by more than its own line.
 */
export function useListContentInsets(bottomRest: number): {
  readonly paddingBottom: number;
  readonly paddingLeft: number;
  readonly paddingRight: number;
} {
  const { bottom } = useContentInsets();
  const { paddingLeft, paddingRight } = useCenteredContentInsets();
  const paddingBottom = bottom + bottomRest;
  return useMemo(
    () => ({ paddingBottom, paddingLeft, paddingRight }),
    [paddingBottom, paddingLeft, paddingRight],
  );
}

/**
 * The measure a single column of content holds inside a container whose outer
 * gutters and insets are already applied (such as `<Screen>` or a padded overlay).
 * Returns unbounded width on compact iOS screens, `960pt` on wide iOS screens,
 * and `640pt` on Android.
 */
export function useReadingColumn(): ViewStyle {
  const { readingWidth } = useLayout();
  return useMemo<ViewStyle>(
    () =>
      readingWidth === null
        ? { alignSelf: "center", width: "100%" }
        : { alignSelf: "center", maxWidth: readingWidth, width: "100%" },
    [readingWidth],
  );
}

/**
 * The layout this screen's pane asks for. The pane's own frame and side insets
 * decide it, not the window's: beside a docked sidebar, vertical bar, or page,
 * a screen has the usable width it is drawn in.
 */
export function useLayout(): Layout {
  const { height, width } = useSafeAreaFrame();
  const insets = useContentInsets();
  return deriveLayout(width, height, { insets, platform: Platform.OS });
}

const styles = StyleSheet.create({
  screen: { backgroundColor: color.background, flex: 1 },
});
