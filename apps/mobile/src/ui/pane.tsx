import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import {
  I18nManager,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import {
  SafeAreaProvider,
  useSafeAreaFrame,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import {
  NativePaneBarInsetsView,
  type NativeEdgeInsets,
  type NativePaneBarInsets,
} from "../../modules/native-layout/index.js";
import { noInsets, type EdgeInsets } from "../layout.js";
import { useNativeLayoutMetrics } from "./native-layout.js";
import { physicalPadding } from "./physical-edges.js";
import { deriveTopBand, topBarExtent, type TopBand } from "./top-band.js";

const ClearanceContext = createContext<EdgeInsets>(noInsets);
const GeometryContext = createContext("");
const InViewContext = createContext(true);
const PaneBarContext = createContext<NativeEdgeInsets | null | undefined>(undefined);

/**
 * One pane of a layout surface: a sidebar column, the stack beside it, a page
 * or its conversation, or a presented sheet.
 *
 * Its safe area is its own native view's, measured by the platform where the
 * pane actually is, so a pane beside another one has no inset on the edge it
 * shares with it, a pane under the vertical bar has one, and a sheet has the
 * insets of where it was presented rather than of the screen under it. What
 * the platform reserves inside a surface — a camera island, a short division —
 * is not in any safe area, so the surface that measured it hands each pane the
 * clearance its own edges need.
 */
export function Pane(props: {
  readonly children: ReactNode;
  /** Obstructions over this pane, as edge distances. A nested pane replaces its parent's. */
  readonly clearance?: EdgeInsets;
  /**
   * Where the surface placed this pane, as a key that changes whenever the
   * arrangement does. It joins its parent's, so a pane nested in a pane hears
   * either surface rearranging.
   */
  readonly geometry?: string;
  /**
   * Kept mounted out of view while its screen is in front, as a page's
   * companion is in a window too narrow for two. Its surface hides it; this
   * tells what is inside, and every pane nested in it, that nobody sees it.
   */
  readonly hidden?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}): ReactNode {
  // Held by value: every content inset in the pane reads this, so a new object
  // with the same edges — each time the surface re-renders — must not reach them.
  const { bottom, left, right, top } = props.clearance ?? noInsets;
  const clearance = useMemo(() => ({ bottom, left, right, top }), [bottom, left, right, top]);
  const parent = useContext(GeometryContext);
  const geometry = props.geometry === undefined ? parent : `${parent}/${props.geometry}`;
  const inView = useContext(InViewContext) && props.hidden !== true;
  const root = useNativeLayoutMetrics();
  const rootInBand =
    root !== null &&
    deriveTopBand({
      bar: root.topBarInsets ?? null,
      clearance: noInsets,
      safe: root.safeArea,
      width: root.width,
    }).inBand;
  const [ownBar, setOwnBar] = useState<NativeEdgeInsets | null>(null);
  const onBarInsetsChange = useCallback((event: NativeSyntheticEvent<NativePaneBarInsets>) => {
    const next = event.nativeEvent.top;
    setOwnBar((prev) =>
      prev !== null &&
      prev.top === next.top &&
      prev.left === next.left &&
      prev.bottom === next.bottom &&
      prev.right === next.right
        ? prev
        : next,
    );
  }, []);
  // Keep the passive observer mounted whenever native layout metrics are active so a transient
  // status-bar veil never tears it down or drops its restoration event. Seed from root until
  // this pane's own observer reports where it stands in the window.
  const paneBar = rootInBand ? (ownBar ?? root.topBarInsets ?? null) : null;
  return (
    <SafeAreaProvider style={props.style} testID={props.testID}>
      {root !== null && NativePaneBarInsetsView !== null ? (
        <NativePaneBarInsetsView
          geometry={geometry}
          onBarInsetsChange={onBarInsetsChange}
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          testID={`pane-bar:${geometry}`}
        />
      ) : null}
      <GeometryContext.Provider value={geometry}>
        <InViewContext.Provider value={inView}>
          <ClearanceContext.Provider value={clearance}>
            <PaneBarContext.Provider value={paneBar}>{props.children}</PaneBarContext.Provider>
          </ClearanceContext.Provider>
        </InViewContext.Provider>
      </GeometryContext.Provider>
    </SafeAreaProvider>
  );
}

/**
 * Hands a layer the clearance its surface measured over it where the layer
 * cannot be a pane of its own: the drawer, which slides over the screen, so a
 * native view measuring where it stands would read a place it is only passing
 * through. Its safe area and bar band stay the window's; this joins them the
 * way a pane's clearance does, so its top band and content insets account for
 * what the surface reserves over it in one place.
 */
export function PaneClearance(props: {
  readonly children: ReactNode;
  readonly clearance: EdgeInsets;
}): ReactNode {
  const { bottom, left, right, top } = props.clearance;
  const clearance = useMemo(() => ({ bottom, left, right, top }), [bottom, left, right, top]);
  return <ClearanceContext.Provider value={clearance}>{props.children}</ClearanceContext.Provider>;
}

/** The obstructions over this pane as edge distances, apart from its safe area. */
export function usePaneClearance(): EdgeInsets {
  return useContext(ClearanceContext);
}

/**
 * Whether this pane is drawn where the reader can see it. A pane kept mounted
 * out of view is like a screen under another in the stack: it claims nothing,
 * marks nothing read and lets go of the keyboard and microphone, so what reads
 * navigation focus for that asks here as well.
 */
export function usePaneInView(): boolean {
  return useContext(InViewContext);
}

/**
 * How far this pane's content keeps from each edge: its own safe area, or the
 * clearance its surface measured over it, whichever is further.
 */
export function useContentInsets(): EdgeInsets {
  const safe = useSafeAreaInsets();
  const clearance = useContext(ClearanceContext);
  return useMemo(
    () => ({
      bottom: Math.max(safe.bottom, clearance.bottom),
      left: Math.max(safe.left, clearance.left),
      right: Math.max(safe.right, clearance.right),
      top: Math.max(safe.top, clearance.top),
    }),
    [clearance, safe.bottom, safe.left, safe.right, safe.top],
  );
}

/**
 * Where a pane's own top row stands: inside iPhone Duo's top bar band beside its
 * status items when UIKit places a 44pt bar there, or below the pane's top inset.
 */
export function useTopBand(): TopBand {
  const safe = useSafeAreaInsets();
  const clearance = useContext(ClearanceContext);
  const paneBar = useContext(PaneBarContext);
  const root = useNativeLayoutMetrics();
  const bar = paneBar === undefined ? (root?.topBarInsets ?? null) : paneBar;
  const { width } = useSafeAreaFrame();
  const barTop = bar?.top;
  const barLeft = bar?.left;
  const barBottom = bar?.bottom;
  const barRight = bar?.right;
  return useMemo(
    () =>
      deriveTopBand({
        bar:
          barTop === undefined ||
          barLeft === undefined ||
          barBottom === undefined ||
          barRight === undefined
            ? null
            : { bottom: barBottom, left: barLeft, right: barRight, top: barTop },
        clearance,
        safe: { bottom: safe.bottom, left: safe.left, right: safe.right, top: safe.top },
        width,
      }),
    [
      barBottom,
      barLeft,
      barRight,
      barTop,
      clearance,
      safe.bottom,
      safe.left,
      safe.right,
      safe.top,
      width,
    ],
  );
}

/**
 * Places a single 44pt top row either inside iPhone Duo's 82pt top band (beside
 * the status items) or under the pane's top inset with its vertical gaps.
 */
export function TopBandRow(props: {
  readonly band?: TopBand | undefined;
  readonly children: ReactNode;
  readonly gap: { readonly above: number; readonly below: number };
  readonly onLayout?: ((event: LayoutChangeEvent) => void) | undefined;
  /** Optional absolute overlay anchored to the full TopBandRow frame (e.g. collapsed expand pill). */
  readonly overlay?: ReactNode;
  readonly pointerEvents?: ViewProps["pointerEvents"];
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string | undefined;
}): ReactNode {
  const live = useTopBand();
  const band = props.band ?? live;
  const rtl = I18nManager?.isRTL === true;
  const place: ViewStyle = band.inBand
    ? { minHeight: band.under, paddingTop: band.rowTop }
    : { paddingBottom: props.gap.below, paddingTop: band.rowTop + props.gap.above };
  return (
    <View
      onLayout={props.onLayout}
      pointerEvents={props.pointerEvents ?? "box-none"}
      style={[props.style, place, physicalPadding(band.left, band.right, rtl)]}
      testID={props.testID}
    >
      <View pointerEvents="box-none" style={topBandRowStyles.row}>
        {props.children}
      </View>
      {props.overlay}
    </View>
  );
}

const topBandRowStyles = StyleSheet.create({
  row: { justifyContent: "center", minHeight: topBarExtent },
});

/**
 * The arrangement this pane was placed by, as a key. A pane can move without
 * changing size — a sidebar or a vertical bar appearing, a posture change — and
 * anything aimed at where it was, such as a touch held on a remote picture,
 * must not survive that.
 */
export function usePaneGeometry(): string {
  return useContext(GeometryContext);
}

/**
 * A pane's content kept to its insets, for content that does not place its
 * own: a remote page, its address and dialogs. Scrolling content pads itself
 * so it can run under the insets and still end clear of them.
 */
export function InsetView(props: {
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}): ReactNode {
  const insets = useContentInsets();
  const rtl = I18nManager?.isRTL === true;
  return (
    <View
      style={[
        props.style,
        physicalPadding(insets.left, insets.right, rtl),
        {
          paddingBottom: insets.bottom,
          paddingTop: insets.top,
        },
      ]}
      testID={props.testID}
    >
      {props.children}
    </View>
  );
}
