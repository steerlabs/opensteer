import type { Tab } from "@opensteer/core";
import type { HostClient, TabPreviewSource } from "@opensteer/client/host";
import { useTabPreviewImage } from "@opensteer/client/react";
import {
  createContext,
  use,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { StyleSheet, View, type HostInstance, type LayoutRectangle } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import { TabPicture } from "../screens/tab-picture.js";
import { color, space } from "../theme.js";
import { physicalSide } from "../ui/physical-edges.js";
import { AddressText } from "../ui/address-text.js";
import { AppText } from "../ui/primitives.js";
import { useTabChrome } from "./local-tabs.js";
import { tabSiteLabel } from "./site-label.js";
import type { Direction, TabSwipe } from "./tab-swipe.js";

interface Slide {
  readonly from: string;
  readonly id: string;
  readonly direction: number;
  readonly frame: LayoutRectangle;
  readonly offset: TabSwipe["offset"];
  readonly rtl: boolean;
}

interface Handoff {
  readonly show: (
    direction: Direction,
    swipe: TabSwipe,
    stage: HostInstance | null,
    sides: { readonly left: number; readonly right: number },
  ) => void;
  readonly arrived: () => void;
}

const SwipeContext = createContext<Handoff | null>(null);

export function useSwipeArrival() {
  return use(SwipeContext)?.arrived;
}

/**
 * Keep the same native image mounted from the first drag until the destination
 * can draw. It belongs to the pane, since changing tabs must detach the former
 * viewer and its input handlers, even while the new session is being activated.
 */
export function TabSwipeLayer({
  hostClient,
  tabId,
  children,
  shown,
}: {
  hostClient: HostClient;
  tabId: string;
  children: ReactNode;
  shown: boolean;
}) {
  const pane = useRef<HostInstance>(null);
  const [slide, setSlide] = useState<Slide | null>(null);
  const handoff = useMemo<Handoff>(
    () => ({
      arrived: () => setSlide((current) => (current?.id === tabId ? null : current)),
      show(direction, swipe, stage, { left, right }) {
        const id = direction === 1 ? swipe.next : direction === -1 ? swipe.previous : undefined;
        if (!id || !stage || !pane.current) {
          setSlide((current) => (current?.from === tabId ? null : current));
          return;
        }
        // Measure only when changing direction. The worklet owns every drag frame.
        stage.measureLayout(pane.current, (stageX, y, stageWidth, height) => {
          const x = stageX + left;
          const width = stageWidth - left - right;
          if (width <= 0 || height <= 0) return;
          setSlide({
            from: tabId,
            id,
            direction: direction * (swipe.rtl ? -1 : 1),
            frame: { x, y, width, height },
            offset: swipe.offset,
            rtl: swipe.rtl,
          });
        });
      },
    }),
    [tabId],
  );
  useEffect(() => {
    if (!slide) return;
    if (!shown || (slide.from !== tabId && slide.id !== tabId)) {
      setSlide(null);
      return;
    }
    if (slide.id !== tabId) return;
    // A stalled activation must still surface the destination's status and retry actions.
    const timer = setTimeout(handoff.arrived, 650);
    return () => clearTimeout(timer);
  }, [handoff, shown, slide, tabId]);
  return (
    <SwipeContext value={handoff}>
      <View ref={pane} collapsable={false} style={styles.current}>
        {children}
        {shown && slide && (slide.from === tabId || slide.id === tabId) ? (
          <Neighbour
            key={slide.id}
            slide={slide}
            selected={slide.id === tabId}
            hostClient={hostClient}
          />
        ) : null}
      </View>
    </SwipeContext>
  );
}

function Neighbour({
  slide,
  selected,
  hostClient,
}: {
  slide: Slide;
  selected: boolean;
  hostClient: HostClient;
}) {
  const { direction, offset, frame, rtl, id } = slide;
  const { width, height, x, y } = frame;
  const beside = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: selected
          ? 0
          : offset.value +
            direction * (width + space[8] * Math.max(0, 1 - Math.abs(offset.value) / width)),
      },
    ],
  }));
  return (
    <View
      pointerEvents={selected ? "auto" : "none"}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="tab-swipe-preview"
      style={[styles.neighbour, physicalSide("left", x, rtl), { top: y, width, height }]}
    >
      <Animated.View style={[styles.current, beside]}>
        <NeighbourPreview hostClient={hostClient} id={id} />
      </Animated.View>
    </View>
  );
}

const noSides = { left: 0, right: 0 } as const;

/** The actual viewer pans with the finger. A neighbour never gets a media lease. */
export function TabSwipeStage({
  swipe,
  children,
  restingHeight,
  bannerInset,
  sides = noSides,
}: {
  swipe: TabSwipe;
  children: ReactNode;
  restingHeight?: number;
  bannerInset?: SharedValue<number>;
  /** What stands over the page's sides, which its neighbour keeps clear of as the page does. */
  sides?: { readonly left: number; readonly right: number };
}) {
  const { offset, preview } = swipe;
  const handoff = use(SwipeContext);
  const stage = useRef<HostInstance>(null);
  useImperativeHandle(
    preview,
    () => (direction) => handoff?.show(direction, swipe, stage.current, sides),
    [handoff, sides, swipe],
  );
  const position = useAnimatedStyle(() => ({
    paddingBottom: bannerInset?.value ?? 0,
    transform: [{ translateX: offset.value }],
  }));
  return (
    <View ref={stage} collapsable={false} style={styles.clip}>
      <Animated.View style={[restingHeight ? { height: restingHeight } : styles.current, position]}>
        {children}
      </Animated.View>
    </View>
  );
}

/** The visible neighbour can read a missing still without waking the page or opening a viewer. */
function NeighbourPreview({ hostClient, id }: { hostClient: HostClient; id: string }) {
  const tab = useTabChrome(hostClient, id);
  const { picture, onError } = useTabPreviewImage(hostClient, tab ?? null);
  return <PagePreview tab={tab} picture={picture} onError={onError} />;
}

/** Keep the same fallback as a neighbour becomes the selected tab. */
export function PagePreview({
  tab,
  picture,
  onError,
}: {
  tab: Tab | undefined;
  picture: TabPreviewSource | null;
  onError: (key: string) => void;
}) {
  const guest = tab?.kind === "page" && !tab.profile;
  const site = guest ? null : tabSiteLabel(tab?.url ?? null);
  const label = site ? (
    <AddressText value={site} numberOfLines={2} role="secondaryMedium" tone="soft" />
  ) : (
    <AppText numberOfLines={1} role="secondaryMedium" tone="soft">
      {guest ? "Guest tab" : tab?.title}
    </AppText>
  );
  return (
    <View pointerEvents="none" style={styles.preview}>
      {picture ? <TabPicture picture={picture} fallback={label} onError={onError} /> : label}
    </View>
  );
}

const styles = StyleSheet.create({
  clip: { flex: 1, minHeight: 0, overflow: "hidden" },
  current: { flex: 1, minHeight: 0 },
  neighbour: { position: "absolute", overflow: "hidden" },
  preview: {
    ...StyleSheet.absoluteFill,
    backgroundColor: color.surfaceElevated,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
});
