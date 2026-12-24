import { createContext, useContext, type ReactNode, type Ref } from "react";
import {
  ScrollView,
  StyleSheet,
  View,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { useContentInsets } from "./pane.js";
import { useSheetChrome } from "./sheet-chrome-context.js";
import { AppText } from "./primitives.js";
import { useCenteredContentInsets, useGutter } from "./screen.js";

/**
 * Where a sheet's content stands, from each of the sheet's own edges: the gutter beside the safe
 * area on that side, and the bottom inset plus a rest. A sheet has a side inset only where
 * something stands over it — iPhone Duo's vertical bar runs down the right of its smaller screen
 * — so the two sides differ there, and everything in the sheet keeps to the same two edges: the
 * bar, a field, a rail that scrolls sideways, every row.
 */
export interface SheetGutters {
  readonly bottom: number;
  /** The gutter alone, without the safe area: how far a rail may run past the column. */
  readonly gutter: number;
  readonly left: number;
  readonly right: number;
}

const GuttersContext = createContext<SheetGutters | null>(null);

export function useSheetGutters(bottomRest: number = space[24]): SheetGutters {
  const gutter = useGutter();
  const insets = useContentInsets();
  const sides = useCenteredContentInsets({ left: gutter, right: gutter });
  return {
    bottom: insets.bottom + bottomRest,
    gutter,
    left: sides.paddingLeft,
    right: sides.paddingRight,
  };
}

/**
 * A route sheet that scrolls, built one way. The scroll view is the sheet's own child, which
 * iOS sizes to each detent, and it is painted with the sheet's surface, so nothing of the stack's
 * darker ground shows between the bar and the content. The bar is its held first child and the
 * content scrolls beneath it. The content is one reading column inside the sheet's gutters
 * (`useSheetGutters`), which is the only place a sheet's side and bottom insets are applied.
 *
 * A sheet whose list stands under something that stays, as Add tabs' does under its search field,
 * is not this: it holds both in one `collapsable={false}` view, or iOS sizes that list too.
 */
export function SheetScroll(props: {
  readonly ref?: Ref<ScrollViewInstance>;
  readonly bar: ReactNode;
  readonly children: ReactNode;
  /** Space between the column's direct children. */
  readonly gap?: number;
  readonly testID?: string;
}): ReactNode {
  const gutters = useSheetGutters();
  // In the platform's own sheet bar (`sheet-chrome.ios.tsx`) the bar draws nothing here and
  // stands over the content instead: the content starts below it, and so does the scroll
  // indicator, while the list itself is the sheet's own size and scrolls to its end.
  const chrome = useSheetChrome();
  const top = chrome?.top ?? 0;
  return (
    <ScrollView
      automaticallyAdjustKeyboardInsets
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      ref={props.ref}
      {...(chrome === null
        ? { stickyHeaderIndices: [0] }
        : { scrollIndicatorInsets: { bottom: 0, left: 0, right: 0, top } })}
      style={styles.sheet}
      testID={props.testID}
    >
      {props.bar}
      <View
        style={{
          gap: props.gap ?? space[16],
          paddingBottom: gutters.bottom,
          paddingTop: top + space[8],
          paddingLeft: gutters.left,
          paddingRight: gutters.right,
        }}
      >
        <GuttersContext value={gutters}>{props.children}</GuttersContext>
      </View>
    </ScrollView>
  );
}

/**
 * A row that scrolls sideways inside a sheet's column — chips, choices — running past the
 * column into the gutter on each side, so what is cut off at the edge reads as more to scroll
 * rather than as a row clipped by padding. It stops at the sheet's safe area: under iPhone Duo's
 * vertical bar nothing can be reached, so nothing is drawn there either.
 */
export function SheetRail(props: {
  readonly accessibilityLabel?: string;
  readonly children: ReactNode;
  readonly gap?: number;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const gutters = useContext(GuttersContext);
  const gutter = gutters?.gutter ?? 0;
  return (
    <View style={[{ marginLeft: -gutter, marginRight: -gutter }, props.style]}>
      <ScrollView
        accessibilityLabel={props.accessibilityLabel}
        contentContainerStyle={{
          gap: props.gap ?? space[8],
          paddingLeft: gutter,
          paddingRight: gutter,
        }}
        horizontal
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
      >
        {props.children}
      </ScrollView>
      {/* What runs past the trailing gutter fades into the sheet, so a cut-off item reads as
          more to scroll. At rest the gutter is the rail's own padding: nothing it fades. */}
      <View pointerEvents="none" style={[styles.railFade, { width: gutter }]} />
    </View>
  );
}

/**
 * Rows that belong together in a sheet: an optional name over them, and one plate holding the
 * rows with a hairline between each — the app's lit plate, as every group of rows has — so the
 * group reads as one thing without a row needing a fill of its own.
 */
export function SheetGroup(props: {
  readonly children: ReactNode;
  readonly label?: string;
}): ReactNode {
  const rows = (Array.isArray(props.children) ? props.children.flat() : [props.children]).filter(
    (row) => row !== null && row !== undefined && row !== false,
  );
  if (rows.length === 0) return null;
  return (
    <View style={styles.group}>
      {props.label === undefined ? null : (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.groupLabel}
          tone="muted"
        >
          {props.label}
        </AppText>
      )}
      <View style={styles.plate}>
        {rows.map((row, index) => (
          // A group's rows are written out at the call site in a fixed order: the position in
          // the plate is the identity, and nothing here reorders.
          <View key={index} style={index === 0 ? undefined : styles.separated}>
            {row}
          </View>
        ))}
      </View>
    </View>
  );
}

/** A row's own frame inside a `SheetGroup`: the touch target and the plate's inner edges. */
export const sheetRow = {
  alignItems: "center",
  flexDirection: "row",
  gap: space[12],
  minHeight: touchTarget + space[8],
  paddingHorizontal: space[14],
  paddingVertical: space[10],
} as const satisfies ViewStyle;

/** A row in a `SheetGroup` while it is held. */
export const sheetRowPressed = { backgroundColor: material.selected.backgroundColor } as const;

const styles = StyleSheet.create({
  group: { gap: space[6] },
  groupLabel: { fontWeight: "600", paddingHorizontal: space[4] },
  railFade: {
    backgroundImage: `linear-gradient(to right, ${color.surfaceElevated}00, ${color.surfaceElevated})`,
    bottom: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  // The same lit plate as every group of rows in the app: a sheen from the top, a rim, and a
  // line of light along its top edge.
  plate: { ...material.plate, borderRadius: radius.lg, overflow: "hidden" },
  separated: { borderColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
});
