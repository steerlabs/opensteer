import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { BackHandler, I18nManager, StyleSheet, View, type HostInstance } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { TabPicture, type TabPictureSource } from "../screens/tab-picture.js";
import { color, radius } from "../theme.js";
import { physicalSide } from "../ui/physical-edges.js";
import { useContentInsets } from "../ui/pane.js";

/**
 * A tab opening out of its card, as a phone's browser opens one from its overview: the card
 * grows from where it stands until it fills the pane, its picture going from the card's crop to
 * the page's own place (as wide as the pane, from its top). As soon as the overlay has pixels,
 * the destination mounts underneath so activation, media subscription and first-frame decode overlap
 * with the 300 ms transition. Once the card has finished expanding and the page has said it is
 * there (`arrived`), the card dissolves into the live page.
 *
 * The page must open in the very frame the card grew to, so the shell turns the zoom off
 * (`enabled`) wherever a page takes more room than the grid had: beside a docked sidebar, or
 * across a fold. There, and under Reduce Motion, a tab is pushed as any screen is.
 */

/** Where a card's picture stands in the window, and the picture it shows there, if it holds one. */
export interface ZoomOrigin {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly picture: TabPictureSource | null;
  readonly tabId?: string;
  readonly page?: boolean;
}

/** Pushes a tab's page: `"card"` when it arrives under the card it opened out of. */
export type PushTab = (arrival?: "card") => void;

/** The selected card stays in its grid. Read its current image and position only on return. */
export type ReadCard = () => ZoomOrigin | null;

export interface TabZoom {
  /**
   * Opens a tab out of the card at `origin`. Growth and navigation start together. Where it
   * cannot grow, it pushes at once without an overlay. A card pressed while another is on its
   * way out opens nothing, as a second press of the first would.
   */
  readonly open: (origin: ZoomOrigin, push: PushTab, grid?: RefObject<ReadCard | null>) => void;
  /** Pop after mounting the shrinking card, only if that exact card is still reachable. */
  readonly back: (tabId: string, pop: () => void) => boolean;
  /** The grid that received the pop is ready to appear behind the shrinking card. */
  readonly revealed: (grid: RefObject<ReadCard | null>) => void;
  readonly stage: (tabId: string, bounds: Pane) => void;
  readonly waitsForPicture: (id: number) => boolean;
  /** The page a card opened onto is on screen: the card over it lets go once expanded. */
  readonly arrived: (id?: number) => void;
  /** Cancels an active card overlay (e.g. stale focus or early back navigation). */
  readonly cancel: (id?: number) => void;
  /** The active zoom sequence number while an overlay is open, or null when idle. */
  readonly activeId: (tabId?: string) => number | null;
}

const TabZoomContext = createContext<TabZoom | null>(null);

/** The zoom a grid opens its cards with, or null where no shell draws one. */
export function useTabZoom(): TabZoom | null {
  return use(TabZoomContext);
}

/** How long the card takes to fill the pane. */
const growMs = 300;
/** Off gently and settling slowly, so the eye follows the card the whole way out. */
const settle = Easing.bezier(0.26, 0.5, 0.2, 1);
/** A page that never says it arrived is not waited for: the card lets go anyway. */
const giveUpMs = 650;

/**
 * Where the growing card stands `t` of the way (0 to 1) from its card to the page, for a page
 * laid out `pageWidth` × `pageHeight` at the pane's left and `pageTop` from its top. It is drawn
 * as that page, moved and scaled uniformly, so the picture in it is never stretched; only its
 * height is cut, so on screen it is the card's own rectangle at the start and the page's at the
 * end, and in between the rectangle that takes it from one to the other.
 */
export function cardFrame(
  t: number,
  card: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  page: {
    readonly width: number;
    readonly height: number;
    readonly top: number;
    readonly left?: number;
  },
): {
  readonly scaleX: number;
  readonly scaleY: number;
  readonly translateX: number;
  readonly translateY: number;
  /** The corner laid out, before the scale, so the card's corner on screen goes to none. */
  readonly radius: number;
} {
  "worklet";
  const scaleX = (card.width / page.width) * (1 - t) + t;
  const scaleY = (card.height / page.height) * (1 - t) + t;
  return {
    radius: (radius.lg * (1 - t)) / scaleX,
    scaleX,
    scaleY,
    translateX: (card.x - (page.left ?? 0)) * (1 - t),
    translateY: (card.y - page.top) * (1 - t),
  };
}

/** The image cancels the clip's unequal scales so its pixels stay square.
 * A desktop preview can be far wider than the phone it is opening on. */
export function cardPictureScale(
  frame: Pick<ReturnType<typeof cardFrame>, "scaleX" | "scaleY">,
  crop: number,
  cover: number,
) {
  "worklet";
  const stretch = frame.scaleY / frame.scaleX;
  const scaleX = Math.max(crop, cover * stretch);
  return { scaleX, scaleY: scaleX / stretch };
}

interface Pane {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

function measure(view: HostInstance | null): Pane | null {
  let pane: Pane | null = null;
  view?.measureInWindow((x, y, width, height) => {
    if (width > 0 && height > 0) pane = { x, y, width, height };
  });
  return pane;
}

interface Zooming {
  readonly returning: boolean;
  readonly navigate: PushTab;
  readonly stage: Pane | null;
  readonly id: number;
  readonly origin: ZoomOrigin;
  /** The pane as it stood when the card was pressed, which the card grows to fill. */
  readonly pane: Pane;
}

export function TabZoomLayer(props: {
  readonly children: ReactNode;
  /** Whether a page opens in the same frame the grid has; off, every tab is pushed. */
  readonly enabled: boolean;
}): ReactNode {
  const reduceMotion = useReducedMotion();
  const insets = useContentInsets();
  const [zooming, setZooming] = useState<Zooming | null>(null);
  // The zoom whose page has arrived, by its number.
  const [arrived, setArrived] = useState(0);
  const root = useRef<HostInstance>(null);
  const count = useRef(0);
  const source = useRef<{ grid: RefObject<ReadCard | null>; pane: Pane } | null>(null);
  const stage = useRef<{ tabId: string; bounds: Pane } | null>(null);
  const active = useRef<{ id: number; page: string | null; returning: boolean } | null>(null);
  // A card is on its way out: a press that reaches another is the first one's, and opens nothing.
  const canZoom = useRef(false);
  canZoom.current = props.enabled && !reduceMotion;
  const cancel = useCallback((id?: number) => {
    if (id !== undefined && active.current?.id !== id) return;
    if (active.current?.returning) source.current = null;
    active.current = null;
    setZooming(null);
  }, []);
  const zoom = useMemo<TabZoom>(
    () => ({
      activeId: (tabId) =>
        tabId === undefined || tabId === active.current?.page ? (active.current?.id ?? null) : null,
      waitsForPicture: (id) => id === active.current?.id && active.current.page !== null,
      stage: (tabId, bounds) => {
        stage.current = { tabId, bounds };
        if (active.current?.page !== tabId) return;
        setZooming((current) =>
          !current || current.returning || current.origin.tabId !== tabId
            ? current
            : { ...current, stage: bounds },
        );
      },
      back: (tabId, pop) => {
        if (active.current !== null || !canZoom.current || !source.current) return false;
        const card = source.current.grid.current?.();
        if (!card?.picture || card.tabId !== tabId) return false;
        const pane = measure(root.current);
        const original = source.current.pane;
        if (!pane || pane.width !== original.width || pane.height !== original.height) return false;
        const x = card.x - pane.x;
        const y = card.y - pane.y;
        if (x < 0 || x + card.width > pane.width || y + card.height <= 0 || y >= pane.height)
          return false;
        active.current = { id: ++count.current, page: null, returning: true };
        setZooming({
          id: count.current,
          pane,
          origin: { ...card, x, y },
          returning: true,
          navigate: pop,
          stage: stage.current?.tabId === tabId ? stage.current.bounds : null,
        });
        return true;
      },
      revealed: (grid) => {
        if (source.current?.grid !== grid) return;
        source.current = null;
        if (active.current?.returning) setArrived(active.current.id);
      },
      arrived: (id?: number) => {
        if (!active.current || active.current.returning) return;
        if (id !== undefined && active.current.id !== id) return;
        setArrived(active.current.id);
      },
      cancel,
      open: (origin, push, grid) => {
        if (active.current !== null) return;
        const within = canZoom.current && origin.picture ? measure(root.current) : null;
        source.current = within && grid ? { grid, pane: within } : null;
        stage.current = null;
        if (!within) {
          push();
          return;
        }
        const id = ++count.current;
        active.current = {
          id,
          page: origin.page ? (origin.tabId ?? null) : null,
          returning: false,
        };
        setZooming({
          id,
          origin: { ...origin, x: origin.x - within.x, y: origin.y - within.y },
          pane: within,
          returning: false,
          navigate: push,
          stage: null,
        });
      },
    }),
    [cancel],
  );
  // Android's Back while a card grows is the card's: the page it opens is one Back away anyway.
  const growing = zooming !== null;
  useEffect(() => {
    if (!growing) return;
    const held = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => held.remove();
  }, [growing]);
  return (
    <TabZoomContext value={zoom}>
      <View collapsable={false} ref={root} style={styles.pane}>
        {props.children}
        {zooming === null ? null : (
          <Zoom
            arrived={arrived === zooming.id}
            enabled={props.enabled && !reduceMotion}
            key={zooming.id}
            onDone={cancel}
            insets={insets}
            zooming={zooming}
          />
        )}
      </View>
    </TabZoomContext>
  );
}

function Zoom(props: {
  /** The page under the card is on screen. */
  readonly arrived: boolean;
  readonly enabled: boolean;
  readonly onDone: (id: number) => void;
  readonly insets: ReturnType<typeof useContentInsets>;
  readonly zooming: Zooming;
}): ReactNode {
  const { onDone } = props;
  const { id, origin, pane, navigate, returning, stage } = props.zooming;
  const progress = useSharedValue(returning ? 1 : 0);
  const opacity = useSharedValue(0);
  const shade = useSharedValue(1);
  const [grown, setGrown] = useState(false);
  const markGrown = useCallback(() => setGrown(true), []);
  // Keep the source screen intact until the image view actually has pixels.
  // Navigation and motion then start together, with no decode on the critical path.
  const started = useRef(false);
  const begin = useCallback(() => {
    if (started.current) return;
    started.current = true;
    opacity.value = 1;
    progress.value = withTiming(
      returning ? 0 : 1,
      { duration: returning ? 265 : growMs, easing: settle },
      (finished) => {
        if (finished === false) return;
        scheduleOnRN(markGrown);
      },
    );
    try {
      if (returning) navigate();
      else navigate("card");
    } catch (error) {
      onDone(id);
      throw error;
    }
  }, [id, markGrown, navigate, onDone, opacity, progress, returning]);
  // A failed or evicted thumbnail must never hold up a user's tap. Skip the
  // effect if this isn't a warm image, and let the stack open the tab normally.
  const skip = useCallback(() => {
    const pending = !started.current;
    started.current = true;
    onDone(id);
    if (pending) navigate();
  }, [id, navigate, onDone]);
  useLayoutEffect(() => {
    if (!props.enabled) skip();
  }, [props.enabled, skip]);
  useEffect(() => {
    if (started.current) return;
    const timer = setTimeout(() => {
      if (!started.current) skip();
    }, 120);
    return () => clearTimeout(timer);
  }, [skip]);
  // Neither direction can reveal the outgoing screen while navigation is still committing.
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setGaveUp(true), giveUpMs);
    return () => clearTimeout(timer);
  }, []);
  const release = (grown && props.arrived) || gaveUp;
  const releasing = useRef(false);
  // Reveal the grid as the card returns to it, but never over the outgoing page.
  useEffect(() => {
    if (returning && props.arrived) shade.value = withTiming(0, { duration: 145 });
  }, [props.arrived, returning, shade]);
  useEffect(() => {
    if (!release || releasing.current) return;
    releasing.current = true;
    opacity.value = withTiming(0, { duration: 115 }, () => {
      scheduleOnRN(onDone, id);
    });
  }, [id, onDone, opacity, release]);
  const { picture, x, y } = origin;
  // The static picture starts as the card's top-left crop. During a phone
  // opening, keep that crop covering the pane until the live page takes over.
  const shape = picture === null || picture.height <= 0 ? 0 : picture.width / picture.height;
  // Window coordinates arrive from the actual stage, excluding controls, rails and
  // any paired pane. Before its first layout, stay inside the same physical safe edges.
  const left = stage ? stage.x - pane.x : (props.insets.left ?? 0);
  const pageTop = stage ? stage.y - pane.y : (props.insets.top ?? 0);
  const width = Math.max(1, stage?.width ?? pane.width - left - (props.insets.right ?? 0));
  const height = Math.max(1, stage?.height ?? pane.height - pageTop - (props.insets.bottom ?? 0));
  // Everything is laid out once, as the page it ends as, and scaled, moved and cut from there
  // (`cardFrame`). The picture inside starts as much larger as the card's crop shows it, from
  // the same top-left corner, and the ground under the picture fades in around it.
  const crop = shape === 0 ? 1 : Math.max(1, (origin.height * shape) / origin.width);
  const cover = origin.page && !returning && height > width ? (height * shape) / width : 0;
  const card = { height: origin.height, width: origin.width, x, y };
  const page = { height, left, top: pageTop, width };
  // Size once. The clipping rectangle scales on both axes without a Yoga layout
  // per frame. The image cancels the difference so its pixels stay square.
  const grow = useAnimatedStyle(() => {
    const frame = cardFrame(progress.value, card, page);
    return {
      borderRadius: frame.radius,
      transform: [
        { translateX: frame.translateX },
        { translateY: frame.translateY },
        { scaleX: frame.scaleX },
        { scaleY: frame.scaleY },
      ],
    };
  });
  // Composite the card and its background once. Fading them independently
  // would briefly dim even a white page dissolving into its own picture.
  const layer = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const backdrop = useAnimatedStyle(() => ({
    opacity: returning ? shade.value : Math.min(1, progress.value * 2.5),
  }));
  const place = useAnimatedStyle(() => {
    const t = progress.value;
    const frame = cardFrame(t, card, page);
    const { scaleX, scaleY } = cardPictureScale(frame, crop + (1 - crop) * t, cover);
    return { transform: [{ scaleX }, { scaleY }] };
  });
  return (
    <Animated.View
      needsOffscreenAlphaCompositing
      style={[StyleSheet.absoluteFill, layer]}
      onLayout={({ nativeEvent: { layout } }) => {
        if (Math.abs(layout.width - pane.width) > 1 || Math.abs(layout.height - pane.height) > 1)
          skip();
      }}
    >
      <Animated.View style={[styles.ground, backdrop]} />
      <Animated.View
        pointerEvents="none"
        style={[
          styles.page,
          physicalSide("left", left, I18nManager?.isRTL === true),
          { top: pageTop, width, height },
          grow,
        ]}
      >
        {picture === null || shape === 0 ? null : (
          <Animated.View style={[styles.picture, { height: width / shape, width }, place]}>
            <TabPicture picture={picture} onDisplay={begin} />
          </Animated.View>
        )}
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  ground: { ...StyleSheet.absoluteFill, backgroundColor: color.background },
  // The page the card ends as, scaled from its top-left corner down to the card.
  page: {
    backgroundColor: color.background,
    overflow: "hidden",
    position: "absolute",
    transformOrigin: "left top",
  },
  pane: { flex: 1 },
  picture: {
    left: 0,
    overflow: "hidden",
    position: "absolute",
    top: 0,
    transformOrigin: "left top",
  },
});
