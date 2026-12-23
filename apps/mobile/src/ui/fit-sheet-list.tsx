import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Platform,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
} from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { verticalBarHead } from "../layout.js";
import { color, space } from "../theme.js";
import { SheetWindow, useFitSheetHeight } from "./fit-sheet.js";
import { useContentInsets } from "./pane.js";
import { useVerticalBar } from "./vertical-bar.js";

/**
 * A route sheet that is a list, as tall as what it holds and no taller than its window lets it be:
 * its bar held over the rows as they scroll, and the rows clear of the safe area. The rows bring
 * their own gutters.
 *
 * Beside iPhone Duo's vertical bar the safe area keeps the bar's whole column clear, but a sheet
 * covers the screen's own controls there, and only the status items at the column's head are drawn
 * over it. A sheet that stands wholly below them has its full width.
 */
export function FitSheetList(props: {
  readonly bar: ReactNode;
  readonly children: ReactNode;
  /** The air under the last row, past the safe area. */
  readonly rest?: number;
}): ReactNode {
  const tallest = useFitSheetHeight();
  const window = useWindowDimensions();
  const besideBar = useVerticalBar();
  const safe = useSafeAreaInsets();
  // UIKit stands what a sheet holds on the window's bottom inset, past the height asked of it.
  // Android hands that inset to what the sheet holds instead.
  const windowBottom = useContext(SheetWindow)?.bottom ?? 0;
  const under = Platform.OS === "ios" ? windowBottom : 0;
  const list = useRef<ScrollViewInstance>(null);
  const [belowStatus, setBelowStatus] = useState(false);
  // Read before the sheet is first drawn. Its full width never makes it taller, so it stays below.
  useLayoutEffect(() => {
    if (besideBar)
      list.current?.measure((_x, _y, _width, height) =>
        setBelowStatus(window.height - standsOff - under - height >= verticalBarHead),
      );
  });
  const wide = besideBar && belowStatus;
  const insets = useMemo(() => (wide ? { ...safe, left: 0, right: 0 } : safe), [safe, wide]);
  return (
    <SafeAreaInsetsContext.Provider value={insets}>
      <ScrollView
        ref={list}
        stickyHeaderIndices={[0]}
        style={[styles.sheet, { maxHeight: tallest }]}
      >
        {props.bar}
        <Rows least={space[12] - under} rest={props.rest ?? 0}>
          {props.children}
        </Rows>
      </ScrollView>
    </SafeAreaInsetsContext.Provider>
  );
}

function Rows(props: {
  readonly children: ReactNode;
  readonly least: number;
  readonly rest: number;
}): ReactNode {
  const insets = useContentInsets();
  return (
    <View
      style={{
        paddingBottom: Math.max(insets.bottom + props.rest, props.least),
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      {props.children}
    </View>
  );
}

/** How far off the screen's foot iOS floats a sheet that does not reach its top. */
const standsOff = 8;

const styles = StyleSheet.create({ sheet: { backgroundColor: color.surfaceElevated } });
