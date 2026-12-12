import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { BackHandler, StyleSheet, View, type HostInstance } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { TabPicture, type TabPictureSource } from "../screens/tab-picture.js";
import { color, radius } from "../theme.js";
import { duration } from "../ui/motion.js";
import { useContentInsets } from "../ui/pane.js";

/**
 * A tab opening out of its card, as a phone's browser opens one from its overview: the card
 * grows from where it stands until it fills the pane, its picture going from the card's crop to
 * the page's own place (as wide as the pane, from its top), and lets go into the page once the
 * page is there. It is drawn once, by the shell, over the stack's pane, so it covers the bar
 * over the grid and the bar under it as the page will.
 *
 * It only carries the eye from the card to the page, in three steps that never share a frame.
 * The card grows first, alone, while nothing else is being built, so every frame of it is drawn
 * on the UI thread. Only when it fills the pane is the
 * page pushed, with no transition of its own, under the card's still picture: building a page
 * holds the screen for a moment, and a still picture is the one thing that can be held. The page
 * then says it is there (`arrived`) and the card dissolves into it. The page leaves by the
 * stack's own Back, which a finger can follow.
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
}

/** Pushes a tab's page: `"card"` when it arrives under the card it opened out of. */
export type PushTab = (arrival?: "card") => void;

export interface TabZoom {
  /**
   * Opens a tab out of the card at `origin`: grows the card over the pane, then pushes its page
   * under it. Where it cannot, it pushes at once. A card pressed while another is on its way out
   * opens nothing, as a second press of the first would.
   */
  readonly open: (origin: ZoomOrigin, push: PushTab) => void;
  /** The page a card opened onto is on screen: the card over it lets go. */
  readonly arrived: () => void;
}

const TabZoomContext = createContext<TabZoom | null>(null);

/** The zoom a grid opens its cards with, or null where no shell draws one. */
export function useTabZoom(): TabZoom | null {
  return use(TabZoomContext);
}

/** How long the card takes to fill the pane. */
const growMs = 320;
/** Off gently and settling slowly, so the eye follows the card the whole way out. */
const settle = Easing.bezier(0.4, 0, 0.2, 1);
/** A page that never says it arrived is not waited for: the card lets go anyway. */
const giveUpMs = 1_500;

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
  page: { readonly width: number; readonly height: number; readonly top: number },
): {
  readonly scale: number;
  readonly translateX: number;
  readonly translateY: number;
  /** The height laid out, before the scale. */
  readonly height: number;
  /** The corner laid out, before the scale, so the card's corner on screen goes to none. */
  readonly radius: number;
} {
  "worklet";
  const small = card.width / page.width;
  const scale = small + (1 - small) * t;
  const shown = card.height + (page.height - card.height) * t;
  return {
    height: shown / scale,
    radius: (radius.lg * (1 - t)) / scale,
    scale,
    translateX: card.x * (1 - t),
    translateY: (card.y - page.top) * (1 - t),
  };
}

interface Pane {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface Zooming {
  readonly id: number;
  readonly origin: ZoomOrigin;
  /** The pane as it stood when the card was pressed, which the card grows to fill. */
  readonly pane: Pane;
  readonly push: PushTab;
}

export function TabZoomLayer(props: {
  readonly children: ReactNode;
  /** Whether a page opens in the same frame the grid has; off, every tab is pushed. */
  readonly enabled: boolean;
}): ReactNode {
  const reduceMotion = useReducedMotion();
  const top = useContentInsets().top;
  const [zooming, setZooming] = useState<Zooming | null>(null);
  // The zoom whose page has arrived, by its number.
  const [arrived, setArrived] = useState(0);
  const root = useRef<HostInstance>(null);
  const count = useRef(0);
  // A card is on its way out: a press that reaches another is the first one's, and opens nothing.
  const busy = useRef(false);
  const { enabled } = props;
  const zoom = useMemo<TabZoom>(
    () => ({
      arrived: () => setArrived(count.current),
      open: (origin, push) => {
        if (busy.current) return;
        // Measured as the card is pressed, so the pane is where it stands now. The new
        // architecture answers at once; an answer that has not come is no pane to grow into.
        let pane: Pane | null = null;
        if (enabled && !reduceMotion)
          root.current?.measureInWindow((x, y, width, height) => {
            pane = { height, width, x, y };
          });
        const within = pane as Pane | null;
        if (within === null || within.width <= 0 || within.height <= 0) {
          push();
          return;
        }
        busy.current = true;
        count.current += 1;
        setZooming({
          id: count.current,
          origin: { ...origin, x: origin.x - within.x, y: origin.y - within.y },
          pane: within,
          push,
        });
      },
    }),
    [enabled, reduceMotion],
  );
  const done = useCallback((id: number) => {
    if (count.current === id) busy.current = false;
    setZooming((current) => (current?.id === id ? null : current));
  }, []);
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
        {/* Until the page is there, a touch is the card's: nothing under it opens a second. */}
        {zooming === null ? null : <View style={styles.hold} />}
        {zooming === null ? null : (
          <Zoom
            arrived={arrived === zooming.id}
            key={zooming.id}
            onDone={done}
            top={top}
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
  readonly onDone: (id: number) => void;
  /** How far a page keeps from the pane's top, clear of the status bar. */
  readonly top: number;
  readonly zooming: Zooming;
}): ReactNode {
  const { onDone } = props;
  const { id, origin, pane, push } = props.zooming;
  const { height, width } = pane;
  const progress = useSharedValue(0);
  const letGo = useSharedValue(0);
  const started = useRef(0);
  const pushed = useCallback(() => push("card"), [push]);
  useEffect(() => {
    started.current = Date.now();
    progress.value = withTiming(1, { duration: growMs, easing: settle }, () => {
      scheduleOnRN(pushed);
    });
  }, [progress, pushed]);
  // The card lets go once the page is there and the card has filled the pane, whichever is
  // later; a page that never says so is not waited for.
  const [gaveUp, setGaveUp] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setGaveUp(true), giveUpMs);
    return () => clearTimeout(timer);
  }, []);
  const release = props.arrived || gaveUp;
  useEffect(() => {
    if (!release) return;
    const growing = Math.max(0, growMs - (Date.now() - started.current));
    letGo.value = withDelay(
      growing,
      withTiming(1, { duration: duration.enter }, () => {
        scheduleOnRN(onDone, id);
      }),
    );
  }, [id, letGo, onDone, release]);
  const { picture, x, y } = origin;
  // The picture's own shape. In its card it fills the card from the top-left, as `TabPicture`
  // draws it; as a page it is as wide as the pane, a computer's wider page under the status bar
  // and a phone's own from the very top, as each is then shown.
  const shape = picture === null || picture.height <= 0 ? 0 : picture.width / picture.height;
  const pageTop = shape > 1 ? props.top : 0;
  // Everything is laid out once, as the page it ends as, and scaled, moved and cut from there
  // (`cardFrame`). The picture inside starts as much larger as the card's crop shows it, from
  // the same top-left corner, and the ground under the picture fades in around it.
  const small = origin.width / width;
  const crop = shape === 0 ? 1 : Math.max(1, (origin.height * shape) / origin.width);
  const card = { height: origin.height, width: origin.width, x, y };
  const page = { height: height - pageTop, top: pageTop, width };
  // Its height is the one laid-out value that moves, of one view with nothing laid out in it.
  const grow = useAnimatedStyle(() => {
    const frame = cardFrame(progress.value, card, page);
    return {
      borderRadius: frame.radius,
      height: frame.height,
      opacity: 1 - letGo.value,
      transform: [
        { translateX: frame.translateX },
        { translateY: frame.translateY },
        { scale: frame.scale },
      ],
    };
  });
  const ground = useAnimatedStyle(() => ({ opacity: Math.min(1, progress.value / 0.4) }));
  const place = useAnimatedStyle(() => {
    const t = progress.value;
    const scale = crop + (1 - crop) * t;
    return {
      borderRadius: (radius.lg * (1 - t)) / (scale * (small + (1 - small) * t)),
      transform: [{ scale }],
    };
  });
  return (
    <Animated.View pointerEvents="none" style={[styles.page, { top: pageTop, width }, grow]}>
      <Animated.View style={[styles.ground, ground]} />
      {picture === null || shape === 0 ? null : (
        <Animated.View style={[styles.picture, { height: width / shape, width }, place]}>
          <TabPicture picture={picture} />
        </Animated.View>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  ground: { ...StyleSheet.absoluteFill, backgroundColor: color.background },
  hold: StyleSheet.absoluteFill,
  // The page the card ends as, scaled from its top-left corner down to the card.
  page: { left: 0, overflow: "hidden", position: "absolute", transformOrigin: "left top" },
  pane: { flex: 1 },
  picture: {
    left: 0,
    overflow: "hidden",
    position: "absolute",
    top: 0,
    transformOrigin: "left top",
  },
});
