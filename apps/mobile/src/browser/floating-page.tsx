import { useIsFocused } from "@react-navigation/native";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from "react";
import {
  I18nManager,
  Pressable,
  StyleSheet,
  View,
  type HostInstance,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
} from "react-native";
import Animated, {
  useAnimatedStyle,
  useEvent,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
  type ReduceMotion,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import type { PhoneBrowserPageScroll } from "../../modules/phone-browser/types.js";
import { space, touchTarget } from "../theme.js";
import { TopBandRow, usePaneGeometry, usePaneInView } from "../ui/pane.js";
import { physicalPadding, physicalSide } from "../ui/physical-edges.js";
import type { TopBand } from "../ui/top-band.js";
import {
  capsuleTarget,
  collapseGeometry,
  emptyCapsuleTarget,
  miniLabelCenterX,
  miniPillHeight,
  miniPillWidth,
  type CapsuleTarget,
} from "./bar-collapse.js";
import { barShown, nextBar, travelBar, type BarScroll } from "./floating-bar.js";
import { ToolbarShrinkProvider, type ToolbarShrink } from "./toolbar.js";
import { headBarGap } from "./toolbar-model.js";

const collapseSpring = { dampingRatio: 1, duration: 360 } as const;
const expandSpring = { dampingRatio: 1, duration: 300 } as const;
// Explicitly bypass Reanimated's automatic Reduce Motion jump so the opacity-only dissolve
// renders its intended 200ms crossfade while `collapseGeometry` snaps spatial motion cleanly.
const reduceMotionTiming = {
  duration: 200,
  reduceMotion: "never" as ReduceMotion,
} as const;

/**
 * What the page's own view on this phone is told by the bar around it: which edges its
 * controls float over, and where its scroll goes while its bar shrinks.
 */
export interface PageChrome {
  readonly barInsets: { readonly top: number; readonly bottom: number } | null;
  readonly onPageScroll: ReturnType<typeof usePageScrollHandler> | null;
}

const PageChromeContext = createContext<PageChrome | null>(null);
export const PageChromeProvider = PageChromeContext.Provider;
export function usePageChrome(): PageChrome | null {
  return useContext(PageChromeContext);
}

function usePageScrollHandler(
  bar: SharedValue<BarScroll>,
  progress: SharedValue<number>,
  heldSv: SharedValue<boolean>,
  genSv: SharedValue<number>,
  onShrunk: (shrunk: boolean, generation: number) => void,
  reduceMotion: boolean,
) {
  return useEvent<NativeSyntheticEvent<PhoneBrowserPageScroll>>(
    (event) => {
      "worklet";
      if (heldSv.value) {
        // Keep the scroll baseline pinned to live scroll while held so momentum cannot
        // re-collapse the toolbar during address editing, dialogs, blur, or pane hiding.
        if (bar.value.shrunk || bar.value.from !== event.y) {
          bar.value = { from: event.y, shrunk: false };
        }
        return;
      }
      const previous = bar.value;
      const next = nextBar(previous, event);
      if (next === previous) return;
      bar.value = next;
      if (next.shrunk === previous.shrunk) return;
      const generation = genSv.value + 1;
      genSv.value = generation;
      const to = next.shrunk ? 1 : 0;
      progress.value = reduceMotion
        ? withTiming(to, reduceMotionTiming)
        : withSpring(to, next.shrunk ? collapseSpring : expandSpring);
      scheduleOnRN(onShrunk, next.shrunk, generation);
    },
    ["onPageScroll"],
  );
}

/** Whether the bar is shrunk, as React sees it: for touches, the status-bar veil and VoiceOver. */
interface Shrunk {
  readonly get: () => boolean;
  readonly set: (shrunk: boolean) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

function shrunkStore(): Shrunk {
  let shrunk = false;
  const listeners = new Set<() => void>();
  return {
    get: () => shrunk,
    set: (next) => {
      if (next === shrunk) return;
      shrunk = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface FloatingBarTargetInput {
  readonly barOriginX: number;
  readonly collapsedEdgeOffset: number;
  readonly column: { readonly left: number; readonly right: number };
  readonly fontScale: number;
  readonly hasStandingDot: boolean;
  readonly restCenterFromEdge: number;
  readonly rtl: boolean;
}

export interface FloatingBar {
  readonly edge: "bottom" | "top";
  readonly expand: () => void;
  readonly onPageScroll: ReturnType<typeof usePageScrollHandler>;
  /**
   * How far the person scrolled a page streamed from elsewhere, in screen points (positive reads
   * down): all this phone hears of such a page's scroll.
   */
  readonly onTravel: (dy: number) => void;
  readonly progress: SharedValue<number>;
  readonly reduceMotion: boolean;
  readonly shrink: ToolbarShrink;
  readonly shrunk: Shrunk;
  readonly target: SharedValue<CapsuleTarget>;
  readonly targetRect: CapsuleTarget;
  /** Syncs the measured slot & labels with the page's current held geometry. */
  readonly syncTarget: (input: FloatingBarTargetInput) => void;
}

/**
 * The page's bar, shrinking as the person reads down and returning as they head back. A page on
 * this phone decides it on the UI thread from its own scroll; a page streamed from elsewhere,
 * from the person's travel over it as their touches report it. Either way React hears only each
 * change, never each frame. `held` keeps it whole: while the address is edited, a dialog is up,
 * or the pane is unfocused.
 */
export function useFloatingBar(edge: "bottom" | "top", held: boolean): FloatingBar {
  const focused = useIsFocused();
  const paneInView = usePaneInView();
  const paneGeometry = usePaneGeometry();
  const effectiveHeld = held || !focused || !paneInView;
  const progress = useSharedValue(0);
  const bar = useSharedValue<BarScroll>(barShown);
  const heldSv = useSharedValue(effectiveHeld);
  const genSv = useSharedValue(0);
  const target = useSharedValue<CapsuleTarget>(emptyCapsuleTarget);
  const [shrunk] = useState(shrunkStore);
  const reduceMotion = useReducedMotion();
  const jsGenRef = useRef(0);
  const heldRef = useRef(effectiveHeld);
  useEffect(() => {
    heldRef.current = effectiveHeld;
    heldSv.value = effectiveHeld;
  }, [effectiveHeld, heldSv]);
  const handleShrunk = useCallback(
    (nextShrunk: boolean, generation: number) => {
      // Reject stale queued UI-thread notifications after an explicit JS expand/hold.
      if (generation < jsGenRef.current) return;
      if (heldRef.current && nextShrunk) return;
      jsGenRef.current = generation;
      shrunk.set(nextShrunk);
    },
    [shrunk],
  );
  const onPageScroll = usePageScrollHandler(
    bar,
    progress,
    heldSv,
    genSv,
    handleShrunk,
    reduceMotion,
  );
  // Every change made on this thread supersedes any the UI thread has yet to report.
  const settle = useCallback(
    (nextShrunk: boolean) => {
      const nextGen = Math.max(jsGenRef.current, genSv.value) + 1;
      jsGenRef.current = nextGen;
      genSv.value = nextGen;
      const to = nextShrunk ? 1 : 0;
      progress.value = reduceMotion
        ? withTiming(to, reduceMotionTiming)
        : withSpring(to, nextShrunk ? collapseSpring : expandSpring);
      shrunk.set(nextShrunk);
    },
    [genSv, progress, reduceMotion, shrunk],
  );
  // A streamed page's scroll is only the person's travel over it, summed: it arrives on this
  // thread with their touches, and is read nowhere else.
  const travel = useRef<{ at: number; bar: BarScroll }>({ at: 0, bar: barShown });
  const onTravel = useCallback(
    (dy: number) => {
      if (!Number.isFinite(dy) || dy === 0) return;
      const current = travel.current;
      const was = current.bar.shrunk;
      current.at += dy;
      // Held, the bar stays whole and counts afresh from wherever the person is when it lets go.
      current.bar = heldRef.current
        ? { from: current.at, shrunk: false }
        : travelBar(current.bar, current.at);
      if (current.bar.shrunk !== was) settle(current.bar.shrunk);
    },
    [settle],
  );
  const expand = useCallback(() => {
    bar.value = { from: bar.value.from, shrunk: false };
    travel.current.bar = { from: travel.current.at, shrunk: false };
    settle(false);
  }, [bar, settle]);
  useEffect(() => {
    if (effectiveHeld) expand();
  }, [effectiveHeld, expand]);
  // Any pane rearrangement (rotation, pair appearing/disappearing, fold) returns the bar cleanly.
  const previousGeometry = useRef(paneGeometry);
  useEffect(() => {
    if (previousGeometry.current !== paneGeometry) {
      previousGeometry.current = paneGeometry;
      expand();
    }
  }, [expand, paneGeometry]);

  const barRef = useRef<HostInstance>(null);
  const [slot, setSlot] = useState<{
    readonly width: number;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const [labelCx, setLabelCx] = useState<number | null>(null);
  const [miniLabelW, setMiniLabelW] = useState<number | null>(null);
  const [targetRect, setTargetRect] = useState<CapsuleTarget>(emptyCapsuleTarget);

  const onSlot = useCallback(
    (next: { readonly width: number; readonly x: number; readonly y: number }) => {
      setSlot((current) =>
        current?.width === next.width && current.x === next.x && current.y === next.y
          ? current
          : next,
      );
    },
    [],
  );
  const onLabel = useCallback((cx: number) => {
    setLabelCx((current) => (current !== null && Math.abs(current - cx) < 0.5 ? current : cx));
  }, []);
  const onMiniLabel = useCallback((width: number) => {
    setMiniLabelW((current) =>
      current !== null && Math.abs(current - width) < 0.5 ? current : width,
    );
  }, []);

  const lastTargetKey = useRef("");
  const syncTarget = useCallback(
    (input: FloatingBarTargetInput) => {
      if (slot === null || slot.width <= 0) return;
      const columnWidth = Math.max(0, input.column.right - input.column.left);
      const miniH = miniPillHeight(input.fontScale);
      const miniW = miniPillWidth({
        columnWidth,
        hasStandingDot: input.hasStandingDot,
        labelWidth: miniLabelW ?? 96,
        slotWidth: slot.width,
      });
      const resolvedLabelCx = labelCx ?? slot.width / 2;
      const resolvedMiniLabelCx = miniLabelCenterX(miniW, input.hasStandingDot, input.rtl);
      const next = capsuleTarget({
        barOriginX: input.barOriginX,
        collapsedEdgeOffset: input.collapsedEdgeOffset,
        column: input.column,
        edge,
        labelCx: resolvedLabelCx,
        miniHeight: miniH,
        miniLabelCx: resolvedMiniLabelCx,
        miniWidth: miniW,
        restCenterFromEdge: input.restCenterFromEdge,
        slot,
      });
      const key = `${next.barOriginX}:${next.collapsedEdgeOffset}:${next.slotX}:${next.slotY}:${next.slotWidth}:${next.mini.x}:${next.mini.y}:${next.mini.width}:${next.mini.height}:${next.label.cx}:${next.miniLabel.cx}`;
      if (lastTargetKey.current === key) return;
      lastTargetKey.current = key;
      target.value = next;
      setTargetRect(next);
    },
    [edge, labelCx, miniLabelW, slot, target],
  );

  const shrink = useMemo<ToolbarShrink>(
    () => ({
      bar: barRef,
      edge,
      onLabel,
      onMiniLabel,
      onSlot,
      progress,
      reduceMotion,
      target,
    }),
    [edge, onLabel, onMiniLabel, onSlot, progress, reduceMotion, target],
  );

  return useMemo(
    () => ({
      edge,
      expand,
      onPageScroll,
      onTravel,
      progress,
      reduceMotion,
      shrink,
      shrunk,
      syncTarget,
      target,
      targetRect,
    }),
    [
      edge,
      expand,
      onPageScroll,
      onTravel,
      progress,
      reduceMotion,
      shrink,
      shrunk,
      syncTarget,
      target,
      targetRect,
    ],
  );
}

/**
 * The page's controls over one edge of the page: what stands on the bar (the status row and a
 * call's dock) and, where it floats, the bar itself. It reports its whole height, so the page
 * lays out clear of it once and keeps its size as the bar shrinks and returns.
 */
export const PageEdge = memo(function PageEdge(
  props:
    | {
        readonly band: TopBand;
        readonly bar: ReactNode;
        readonly edge: "top";
        readonly floating: FloatingBar | null;
        readonly label: string;
        readonly onExpand: () => void;
        readonly onHeight: (height: number) => void;
        readonly testID?: string;
      }
    | {
        readonly bar: ReactNode;
        readonly edge: "bottom";
        readonly edgeRef?: Ref<HostInstance>;
        readonly floating: FloatingBar | null;
        readonly label: string;
        readonly lead?: ReactNode;
        readonly onExpand: () => void;
        readonly onHeight: (height: number) => void;
        readonly outset: number;
        readonly sides?: { readonly left: number; readonly right: number };
        readonly testID?: string;
      },
): ReactNode {
  const { floating, onHeight } = props;
  const progress = floating?.progress;
  const target = floating?.target;
  const reduceMotion = floating?.reduceMotion ?? false;
  const follow = useAnimatedStyle(() => {
    if (progress === undefined || target === undefined) return { transform: [{ translateY: 0 }] };
    const g = collapseGeometry(progress.value, reduceMotion);
    return { transform: [{ translateY: target.value.mini.y * g }] };
  });
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => onHeight(event.nativeEvent.layout.height),
    [onHeight],
  );
  const shrunk = useSyncExternalStore(
    floating?.shrunk.subscribe ?? never,
    floating?.shrunk.get ?? whole,
    whole,
  );
  const rtl = I18nManager?.isRTL === true;
  const expandArea = useMemo(() => {
    const t = floating?.targetRect;
    if (!t || t.slotWidth <= 0) {
      return { hitSlop: undefined, style: StyleSheet.absoluteFill };
    }
    const slopY = Math.max(0, Math.ceil((touchTarget - t.mini.height) / 2));
    const slopX = Math.max(space[8], Math.ceil((touchTarget - t.mini.width) / 2));
    return {
      hitSlop: { bottom: slopY, left: slopX, right: slopX, top: slopY },
      style: {
        height: t.mini.height,
        ...physicalSide("left", t.barOriginX + t.slotX + t.mini.x, rtl),
        position: "absolute" as const,
        ...(props.edge === "top"
          ? { top: t.collapsedEdgeOffset }
          : { bottom: t.collapsedEdgeOffset }),
        width: t.mini.width,
      },
    };
  }, [floating?.targetRect, props.edge, rtl]);
  const expandPill =
    props.bar !== null && shrunk ? (
      <Pressable
        accessibilityHint="Shows the page’s controls"
        accessibilityLabel={props.label}
        accessibilityRole="button"
        hitSlop={expandArea.hitSlop}
        onPress={props.onExpand}
        style={expandArea.style}
        testID="page-expand-pill"
      />
    ) : null;
  const bar =
    props.bar === null ? null : (
      <View collapsable={false} pointerEvents="box-none" ref={floating?.shrink.bar}>
        <View
          accessibilityElementsHidden={shrunk}
          importantForAccessibility={shrunk ? "no-hide-descendants" : "auto"}
          pointerEvents={shrunk ? "none" : "box-none"}
        >
          {floating === null ? (
            props.bar
          ) : (
            <ToolbarShrinkProvider value={floating.shrink}>{props.bar}</ToolbarShrinkProvider>
          )}
        </View>
      </View>
    );
  if (props.edge === "top") {
    return (
      <TopBandRow
        band={props.band}
        gap={headBarGap}
        onLayout={onLayout}
        overlay={expandPill}
        style={styles.topEdge}
        testID={props.testID}
      >
        {bar}
      </TopBandRow>
    );
  }
  return (
    <View
      onLayout={onLayout}
      pointerEvents="box-none"
      ref={props.edgeRef}
      style={[
        styles.edge,
        { bottom: 0, paddingBottom: props.outset },
        props.sides ? physicalPadding(props.sides.left, props.sides.right, rtl) : null,
      ]}
      testID={props.testID}
    >
      {props.lead ? (
        <Animated.View pointerEvents="box-none" style={follow}>
          {props.lead}
        </Animated.View>
      ) : null}
      {bar}
      {expandPill}
    </View>
  );
});

const never = () => () => undefined;
const whole = () => false;

const styles = StyleSheet.create({
  edge: { end: 0, position: "absolute", start: 0 },
  topEdge: { end: 0, position: "absolute", start: 0, top: 0 },
});
