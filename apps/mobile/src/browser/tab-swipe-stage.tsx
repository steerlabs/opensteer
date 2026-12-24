import type { Tab } from "@opensteer/core";
import type { HostClient, TabPreviewSource } from "@opensteer/client/host";
import { useTabPreviewImage } from "@opensteer/client/react";
import {
  createContext,
  use,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { StyleSheet, View, type HostInstance, type LayoutRectangle } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { TabPicture } from "../screens/tab-picture.js";
import { color, space } from "../theme.js";
import { physicalSide } from "../ui/physical-edges.js";
import { AddressText } from "../ui/address-text.js";
import { AppText } from "../ui/primitives.js";
import { useTabChrome } from "./local-tabs.js";
import type { PageTone } from "./page-tone.js";
import { tabSiteLabel } from "./site-label.js";
import { SwipeNextContext, type Direction, type TabSwipe } from "./tab-swipe.js";

interface Edges {
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
}

/** Where a tab's picture stands in the place's whole area, and the colour around it there. */
export interface NeighbourPlace {
  readonly ground: string;
  readonly inset: Edges;
}

interface Slide extends NeighbourPlace {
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
    around: Edges,
    place: (id: string) => NeighbourPlace,
  ) => void;
  readonly arrived: () => void;
  /** A neighbour stands behind the page, to be seen beside it as it moves. */
  readonly sliding: boolean;
  /** This page was swiped to and cannot draw yet: its picture stands in its place. */
  readonly waiting: boolean;
  /** The bar's tone on the page that was left, which the next page's bar goes on from. */
  readonly tone: { current: PageTone | null };
}

const SwipeContext = createContext<Handoff | null>(null);

export function useSwipeArrival() {
  return use(SwipeContext)?.arrived;
}

/** The tone a page's bar begins in: its own, or, swiped to, the one the bar has until then. */
export function useSwipeTone(tone: PageTone): PageTone {
  const handoff = use(SwipeContext);
  const [from, setFrom] = useState(() => (handoff?.waiting ? handoff.tone.current : null));
  const shared = handoff?.tone;
  useLayoutEffect(() => {
    if (shared) shared.current = tone;
  }, [shared, tone]);
  // Only for the bar it takes over from: one drawn later begins in the page's own.
  useEffect(() => setFrom(null), []);
  return from ?? tone;
}

/** How long a picture stays behind the page that has come in front of it. */
const lingerMs = 100;

/**
 * Keep the same native image mounted from the first drag until the destination
 * can draw. It belongs to the pane, since changing tabs must detach the former
 * viewer and its input handlers, even while the new session is being activated.
 * It stands behind both pages and so under the bar, which is there from first to last.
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
  const tone = useRef<PageTone | null>(null);
  const [slide, setSlide] = useState<Slide | null>(null);
  /** The slide whose page has come in front of its picture. */
  const [landed, setLanded] = useState<Slide | null>(null);
  const actions = useMemo<Pick<Handoff, "arrived" | "show">>(
    () => ({
      arrived: () =>
        setSlide((current) => {
          if (current?.id === tabId) setLanded(current);
          return current;
        }),
      show(direction, swipe, stage, around, place) {
        const id = direction === 1 ? swipe.next : direction === -1 ? swipe.previous : undefined;
        if (!id || !stage || !pane.current) {
          setSlide((current) => (current?.from === tabId ? null : current));
          return;
        }
        // Measure only when changing direction. The worklet owns every drag frame.
        stage.measureLayout(pane.current, (x, y, width, height) => {
          if (width <= 0 || height <= 0) return;
          setSlide({
            ...place(id),
            from: tabId,
            id,
            direction: direction * (swipe.rtl ? -1 : 1),
            frame: {
              x: x - around.left,
              y: y - around.top,
              width: width + around.left + around.right,
              height: height + around.top + around.bottom,
            },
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
    const timer =
      landed === slide
        ? setTimeout(() => setSlide((current) => (current === slide ? null : current)), lingerMs)
        : setTimeout(actions.arrived, 650);
    return () => clearTimeout(timer);
  }, [actions, landed, shown, slide, tabId]);
  const beside = shown && slide && (slide.from === tabId || slide.id === tabId) ? slide : null;
  const sliding = beside !== null;
  const waiting = beside !== null && beside.id === tabId && landed !== beside;
  const next = useMemo(
    () =>
      beside === null || beside.id === tabId ? null : { id: beside.id, side: beside.direction },
    [beside, tabId],
  );
  const handoff = useMemo<Handoff>(
    () => ({ ...actions, sliding, tone, waiting }),
    [actions, sliding, waiting],
  );
  return (
    <SwipeContext value={handoff}>
      <View ref={pane} collapsable={false} style={styles.current}>
        {beside ? (
          <Neighbour
            key={beside.id}
            slide={beside}
            selected={beside.id === tabId}
            hostClient={hostClient}
          />
        ) : null}
        <View style={styles.current} key="page" pointerEvents="box-none">
          <SwipeNextContext value={next}>{children}</SwipeNextContext>
        </View>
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
  const { direction, offset, frame, ground, id, inset, rtl } = slide;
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
      <Animated.View style={[styles.current, { backgroundColor: ground }, beside]}>
        <View
          style={[
            styles.neighbour,
            physicalSide("left", inset.left, rtl),
            {
              height: height - inset.top - inset.bottom,
              top: inset.top,
              width: width - inset.left - inset.right,
            },
          ]}
        >
          <NeighbourPreview hostClient={hostClient} id={id} />
        </View>
      </Animated.View>
    </View>
  );
}

/**
 * The actual viewer pans with the finger, on its own ground. A neighbour never gets a media lease:
 * its picture stands behind this (`TabSwipeLayer`), so nothing here may be drawn beside the page.
 */
export function TabSwipeStage({
  around,
  children,
  ground,
  place,
  restingHeight,
  swipe,
}: {
  /** What the place has beyond this stage, which a neighbour comes in over as well. */
  around: Edges;
  children: ReactNode;
  ground: string;
  /** Where the picture of the tab it is swiped to stands. */
  place: (id: string) => NeighbourPlace;
  restingHeight?: number;
  swipe: TabSwipe;
}) {
  const { offset, preview } = swipe;
  const handoff = use(SwipeContext);
  const show = handoff?.show;
  const latest = useRef({ around, place });
  latest.current = { around, place };
  const stage = useRef<HostInstance>(null);
  useImperativeHandle(
    preview,
    () => (direction) =>
      show?.(direction, swipe, stage.current, latest.current.around, latest.current.place),
    [show, swipe],
  );
  const position = useAnimatedStyle(() => ({
    transform: [{ translateX: offset.value }],
  }));
  return (
    <View
      ref={stage}
      collapsable={false}
      // At the first and last tab the page gives a little, on its own colour.
      style={[styles.clip, handoff?.sliding ? null : { backgroundColor: ground }]}
    >
      {/* Unseen until it can take its picture's place, always in this one view: moved to another, a
          page loses a frame. */}
      <View
        collapsable={false}
        style={[styles.current, handoff?.waiting ? styles.waiting : null]}
        testID="tab-swipe-page"
      >
        <Animated.View
          style={[
            restingHeight ? { height: restingHeight } : styles.current,
            { backgroundColor: ground },
            position,
          ]}
        >
          {children}
        </Animated.View>
      </View>
    </View>
  );
}

/** What belongs to the page and stands over it, such as its error or its dialog: it moves with it. */
export function SwipeOver(props: {
  readonly children: ReactNode;
  readonly swipe: TabSwipe;
}): ReactNode {
  const { offset } = props.swipe;
  const waiting = use(SwipeContext)?.waiting === true;
  const position = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  return (
    <View
      pointerEvents="box-none"
      style={[StyleSheet.absoluteFill, waiting ? styles.waiting : null]}
    >
      <Animated.View pointerEvents="box-none" style={[styles.current, position]}>
        {props.children}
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
  waiting: { opacity: 0 },
  preview: {
    ...StyleSheet.absoluteFill,
    backgroundColor: color.surfaceElevated,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
});
