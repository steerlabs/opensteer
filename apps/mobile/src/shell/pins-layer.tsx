import { isTabPinned, pinRefusal, tabTakesPin, type HostClient } from "@opensteer/client/host";
import {
  useHostSelector,
  usePlace,
  useTab,
  useTabLayout,
  useTabStrip,
} from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import * as Haptics from "expo-haptics";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  BackHandler,
  I18nManager,
  Pressable,
  StyleSheet,
  View,
  type HostInstance,
} from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { usePlaceStanding } from "../browser/place-agents.js";
import {
  pinPlate,
  pinPlatePlace,
  pinTileAt,
  pinTilePlace,
  type Box,
  type Point,
} from "../tabs/pin-plate.js";
import { pinPlateRadius, PinTile, pinTileRadius, pinWords } from "../tabs/pin-tile.js";
import {
  PinsContext,
  selectTabPins,
  setPinned,
  type Pins,
  type TabsHoldActions,
  type TabsHoldProps,
} from "../tabs/pins.js";
import { useTabListSpans } from "../tabs/use-tabs.js";
import { color, controlFontScaleLimit, radius, space } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { useSelectedHostClient } from "../ui/mobile-client-context.js";
import { appear, bubblePop, exit } from "../ui/motion.js";
import { useContentInsets } from "../ui/pane.js";
import { physicalSide } from "../ui/physical-edges.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { FloatingToast, toastGap, type ToastNotice } from "../ui/toast.js";
import { bottomBarRim, useBottomBar } from "./bottom-bar.js";

/** Long enough that a press meant for Tabs opens Tabs. */
const holdMs = 350;
/** How long a word over the screen's foot stays. */
const sayMs = 4_000;
/** A finger this near the button it held has not left it. */
const stillOnButton = space[12];

/** One place on the raised glass: a pinned tab, or the offer to pin the one in front. */
type Slot = { readonly kind: "pin" | "tab"; readonly tabId: TabId };

interface Raised extends Pick<TabsHoldProps, "front" | "onOpen"> {
  readonly anchor: Box;
  readonly beside: boolean;
  readonly hostClient: HostClient;
  /** The finger that raised them is still down; after it lets go on the button, they wait. */
  readonly held: boolean;
  readonly id: number;
  readonly pane: Box;
}

interface Layer {
  readonly hostClient: HostClient | null;
  /** Where the finger is, from the held button's own corner. */
  readonly fingerX: SharedValue<number>;
  readonly fingerY: SharedValue<number>;
  readonly raise: (from: Omit<Raised, "id" | "pane">) => void;
  /** A Tabs button over this tab can be held; what it returns says it no longer can. */
  readonly holding: (front: TabId) => () => void;
  /** The finger let go there, or its touch was taken away. */
  readonly letGo: (at: Point | null) => void;
}

/** A view at the foot of a tab's screen, which a word said over it stands above. */
interface Standing {
  readonly tabId: string;
  readonly view: RefObject<HostInstance | null>;
}

const LayerContext = createContext<Layer | null>(null);

/**
 * Holding Tabs, from any screen that has the button: the pinned tabs rise out of it, the finger
 * slides to one, its name shown as it passes, and letting go opens it, all in one movement. Let
 * go on the button and they stay to be tapped; anywhere else puts them away. Over a tab that is
 * not pinned, the first place offers to pin it.
 *
 * It is drawn over the stack's pane, dock included, so it looks and works the same from a chat, a
 * page and the bar at the screen's side. Nothing of it exists until a hold.
 */
export function PinsLayer(props: {
  readonly children: ReactNode;
  /** The screen in front: another one coming up puts the pins away. */
  readonly screen: string | null;
}): ReactNode {
  const hostClient = useSelectedHostClient();
  const bar = useBottomBar();
  const root = useRef<HostInstance>(null);
  const fingerX = useSharedValue(0);
  const fingerY = useSharedValue(0);
  const [raised, setRaised] = useState<Raised | null>(null);
  const current = useRef<Raised | null>(null);
  const serial = useRef(0);
  const slotAt = useRef<((at: Point) => Slot | null) | null>(null);
  const [said, setSaid] = useState<ToastNotice | null>(null);
  /** How far up the pane the screen's foot comes; kept as a word leaves, so it fades in place. */
  const [foot, setFoot] = useState(0);

  const put = useCallback((next: Raised | null) => {
    current.current = next;
    setRaised(next);
  }, []);
  const close = useCallback(() => put(null), [put]);
  useEffect(close, [close, hostClient, props.screen]);

  const fronts = useRef<readonly TabId[]>([]);
  const holding = useCallback<Layer["holding"]>((front) => {
    fronts.current = [...fronts.current, front];
    return () => {
      const at = fronts.current.indexOf(front);
      fronts.current = fronts.current.filter((_, index) => index !== at);
    };
  }, []);
  const standing = useRef(new Set<Standing>());
  const stands = useCallback<Pins["stands"]>((tabId, view) => {
    const entry = { tabId, view };
    standing.current.add(entry);
    return () => void standing.current.delete(entry);
  }, []);
  const say = useCallback<Pins["say"]>((tabId, message) => {
    const views = [...standing.current].flatMap(({ tabId: on, view }) =>
      on === tabId && view.current !== null ? [view.current] : [],
    );
    footHeight(root.current, views, (height) => {
      setFoot(height);
      setSaid({ key: String(++serial.current), message });
    });
  }, []);
  const pins = useMemo<Pins>(
    () => ({
      Hold: HeldTabs,
      holds: (tabId) => fronts.current.includes(tabId),
      say,
      stands,
    }),
    [say, stands],
  );
  useEffect(() => {
    if (said === null) return;
    const timer = setTimeout(() => setSaid(null), sayMs);
    return () => clearTimeout(timer);
  }, [said]);

  const choose = useCallback(
    (slot: Slot) => {
      const from = current.current;
      close();
      if (from === null) return;
      if (slot.kind === "pin") void setPinned(from.hostClient, slot.tabId, true, pins);
      else if (slot.tabId !== from.front) from.onOpen(slot.tabId);
    },
    [close, pins],
  );
  const raise = useCallback<Layer["raise"]>(
    (from) => {
      root.current?.measureInWindow((x, y, width, height) => {
        if (width <= 0 || height <= 0) return;
        const anchor = { ...from.anchor, x: from.anchor.x - x, y: from.anchor.y - y };
        put({ ...from, anchor, id: ++serial.current, pane: { height, width, x, y } });
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      });
    },
    [put],
  );
  const letGo = useCallback<Layer["letGo"]>(
    (at) => {
      const from = current.current;
      if (from === null || !from.held) return;
      const slot = at === null ? null : (slotAt.current?.(at) ?? null);
      if (slot !== null) choose(slot);
      else if (
        at !== null &&
        at.x > -stillOnButton &&
        at.y > -stillOnButton &&
        at.x < from.anchor.width + stillOnButton &&
        at.y < from.anchor.height + stillOnButton
      )
        put({ ...from, held: false });
      else close();
    },
    [choose, close, put],
  );
  const layer = useMemo<Layer>(
    () => ({ fingerX, fingerY, holding, hostClient, letGo, raise }),
    [fingerX, fingerY, holding, hostClient, letGo, raise],
  );

  return (
    <PinsContext value={pins}>
      <LayerContext value={layer}>
        <View
          collapsable={false}
          onLayout={({ nativeEvent: { layout } }) => {
            const pane = current.current?.pane;
            if (pane && (pane.width !== layout.width || pane.height !== layout.height)) close();
          }}
          ref={root}
          style={styles.pane}
        >
          {props.children}
          <FloatingToast
            bottom={Math.max(bar.bottom + bar.height, foot) + toastGap}
            column={bar.column}
            left={bar.left}
            notice={said}
            right={bar.right}
            testID="pins-toast"
          />
          {raised === null ? null : (
            <RaisedPins
              fingerX={fingerX}
              fingerY={fingerY}
              key={raised.id}
              onChoose={choose}
              onClose={close}
              raised={raised}
              slotAt={slotAt}
            />
          )}
        </View>
      </LayerContext>
    </PinsContext>
  );
}

/** How far up from the pane's bottom edge the highest of these views comes. */
function footHeight(
  pane: HostInstance | null,
  views: readonly HostInstance[],
  onHeight: (height: number) => void,
): void {
  if (pane === null || views.length === 0) return onHeight(0);
  pane.measureInWindow((_x, paneY, _width, paneHeight) => {
    let height = 0;
    let left = views.length;
    for (const view of views)
      view.measureInWindow((_viewX, y, _viewWidth, viewHeight) => {
        if (viewHeight > 0) height = Math.max(height, paneY + paneHeight - y);
        if (--left === 0) onHeight(height);
      });
  });
}

/** What the glass holds over this tab, in order. Nothing to raise where it is empty. */
function usePinSlots(hostClient: HostClient, front: TabId | null): readonly Slot[] {
  const available = useHostSelector(hostClient, selectTabPins);
  const { pinned } = useTabStrip(hostClient);
  const layout = useTabLayout(hostClient);
  const tab = useTab(hostClient, front);
  const offered =
    tab !== undefined &&
    tabTakesPin({ tabPinsAvailable: available }, tab) &&
    !isTabPinned(layout, tab.tabId) &&
    pinRefusal(layout, tab) === null
      ? tab.tabId
      : null;
  return useMemo(
    () => [
      ...(offered === null ? [] : [{ kind: "pin" as const, tabId: offered }]),
      ...pinned.map((tabId) => ({ kind: "tab" as const, tabId })),
    ],
    [offered, pinned],
  );
}

const noActions: TabsHoldActions = {};

function HeldTabs(props: TabsHoldProps): ReactNode {
  const hostClient = use(LayerContext)?.hostClient ?? null;
  return hostClient === null ? (
    props.children(noActions)
  ) : (
    <HoldArea {...props} hostClient={hostClient} />
  );
}

function HoldArea(props: TabsHoldProps & { readonly hostClient: HostClient }): ReactNode {
  const { fingerX, fingerY, holding, letGo, raise } = use(LayerContext)!;
  const { front, hostClient } = props;
  const button = useRef<HostInstance>(null);
  const slots = usePinSlots(hostClient, front);
  const enabled = slots.length > 0 && props.enabled !== false;
  useEffect(() => (front === null ? undefined : holding(front)), [front, holding]);
  const latest = useRef(props);
  latest.current = props;
  const start = useCallback(
    (held: boolean) => {
      const { beside = false, front, onOpen } = latest.current;
      button.current?.measureInWindow((x, y, width, height) =>
        raise({ anchor: { height, width, x, y }, beside, front, held, hostClient, onOpen }),
      );
    },
    [hostClient, raise],
  );
  const gesture = usePanGesture({
    activateAfterLongPress: holdMs,
    enabled,
    maxPointers: 1,
    onActivate: (event) => {
      "worklet";
      fingerX.value = event.x;
      fingerY.value = event.y;
      scheduleOnRN(start, true);
    },
    onDeactivate: (event) => {
      "worklet";
      scheduleOnRN(letGo, event.canceled ? null : { x: event.x, y: event.y });
    },
    onUpdate: (event) => {
      "worklet";
      fingerX.value = event.x;
      fingerY.value = event.y;
    },
  });
  const actions = useMemo<TabsHoldActions>(
    () =>
      enabled
        ? {
            accessibilityActions: [{ label: "Show pinned tabs", name: "pins" }],
            onAccessibilityAction: ({ nativeEvent }) => {
              if (nativeEvent.actionName === "pins") start(false);
            },
          }
        : noActions,
    [enabled, start],
  );
  return (
    <GestureDetector gesture={gesture}>
      <View collapsable={false} ref={button}>
        {props.children(actions)}
      </View>
    </GestureDetector>
  );
}

function RaisedPins(props: {
  readonly fingerX: SharedValue<number>;
  readonly fingerY: SharedValue<number>;
  readonly onChoose: (slot: Slot) => void;
  readonly onClose: () => void;
  readonly raised: Raised;
  /** Which place a finger there is on, for the layer to ask as it lets go. */
  readonly slotAt: RefObject<((at: Point) => Slot | null) | null>;
}): ReactNode {
  const { fingerX, fingerY, onChoose, onClose, raised, slotAt } = props;
  const { anchor, held, hostClient, pane } = raised;
  const rtl = I18nManager?.isRTL === true;
  const insets = useContentInsets();
  const slots = usePinSlots(hostClient, raised.front);
  const { showProfile } = useTabListSpans(hostClient);
  const count = slots.length;
  const edge = {
    left: insets.left + space[8],
    right: insets.right + space[8],
    top: insets.top + space[8],
  };
  const plate = pinPlate(count, pane.width - edge.left - edge.right);
  const place = pinPlatePlace({ anchor, beside: raised.beside, edge, pane, plate });
  // The finger is told from the button's corner; the glass, from the pane's.
  const dx = anchor.x - place.x;
  const dy = anchor.y - place.y;
  useImperativeHandle(slotAt, () => (at: Point) => {
    const index = pinTileAt(plate, count, at.x + dx, at.y + dy, rtl);
    return slots[index] ?? null;
  });

  const under = useSharedValue(-1);
  const [over, setOver] = useState(-1);
  const pass = useCallback((index: number) => {
    setOver(index);
    if (index >= 0) void Haptics.selectionAsync();
  }, []);
  useAnimatedReaction(
    () => (held ? pinTileAt(plate, count, fingerX.value + dx, fingerY.value + dy, rtl) : -1),
    (index, before) => {
      if (index === before || (before === null && index < 0)) return;
      under.value = index;
      scheduleOnRN(pass, index);
    },
  );

  // Emptied by another device, or the last pin gone: nothing is left to choose.
  useEffect(() => {
    if (count === 0) onClose();
  }, [count, onClose]);
  useEffect(() => {
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      onClose();
      return true;
    });
    return () => back.remove();
  }, [onClose]);

  const onRight = anchor.x + anchor.width / 2 > pane.width / 2;
  const label = raisedLabelPlace({ edge, onRight, pane, place, plate });
  const passed = slots[over];
  return (
    <View
      accessibilityLabel="Pinned tabs"
      accessibilityViewIsModal
      onAccessibilityEscape={onClose}
      style={StyleSheet.absoluteFill}
      testID="raised-pins"
    >
      <Animated.View entering={appear} exiting={exit} style={StyleSheet.absoluteFill}>
        <Pressable
          accessibilityLabel="Close pinned tabs"
          accessibilityRole="button"
          onPress={onClose}
          style={styles.scrim}
          testID="raised-pins-scrim"
        />
      </Animated.View>
      {held ? (
        <Animated.View
          accessibilityElementsHidden
          entering={appear}
          exiting={exit}
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={[
            styles.label,
            physicalSide(label.side, label.inset, rtl),
            label.block,
            { maxWidth: label.maxWidth },
          ]}
          testID="raised-pins-label"
        >
          <GlassSurface shape="capsule" style={styles.labelGlass} tint={color.floatTint}>
            {passed === undefined ? (
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                numberOfLines={1}
                role="secondary"
                tone="soft"
              >
                Slide to a tab
              </AppText>
            ) : (
              <SlotName hostClient={hostClient} showProfile={showProfile} slot={passed} />
            )}
          </GlassSurface>
        </Animated.View>
      ) : null}
      <Animated.View
        entering={bubblePop}
        exiting={exit}
        style={[
          styles.plate,
          physicalSide("left", place.x, rtl),
          {
            height: plate.height,
            top: place.y,
            transformOrigin: [
              anchor.x + anchor.width / 2 - place.x,
              place.from === "below" ? 0 : plate.height,
              0,
            ],
            width: plate.width,
          },
        ]}
        testID="raised-pins-plate"
      >
        <GlassSurface radius={pinPlateRadius} style={styles.plateGlass} tint={color.floatTint}>
          {slots.map((slot, index) => (
            <RaisedSlot
              hostClient={hostClient}
              index={index}
              key={slot.tabId}
              onPress={() => onChoose(slot)}
              over={over === index}
              place={pinTilePlace(plate, index)}
              selected={slot.kind === "tab" && slot.tabId === raised.front}
              showProfile={showProfile}
              size={plate.tile}
              slot={slot}
              under={under}
            />
          ))}
        </GlassSurface>
      </Animated.View>
    </View>
  );
}

/** Over the glass, clear of the hand below it; beside it where the glass hangs from the top. */
export function raisedLabelPlace(input: {
  readonly edge: { readonly left: number; readonly right: number };
  readonly onRight: boolean;
  readonly pane: { readonly width: number; readonly height: number };
  readonly place: ReturnType<typeof pinPlatePlace>;
  readonly plate: { readonly width: number; readonly height: number };
}) {
  const { edge, onRight, pane, place, plate } = input;
  const end = place.x + plate.width;
  const beside = onRight ? place.x - edge.left : pane.width - edge.right - end;
  if (place.from === "below" && beside >= leastLabel + labelGap)
    return {
      block: { top: place.y + (plate.height - labelHeight) / 2 },
      inset: (onRight ? pane.width - place.x : end) + labelGap,
      maxWidth: beside - labelGap,
      side: onRight ? ("right" as const) : ("left" as const),
    };
  return {
    block:
      place.from === "below"
        ? { top: place.y + plate.height + labelGap }
        : { bottom: pane.height - place.y + labelGap },
    inset: onRight ? pane.width - end : place.x,
    maxWidth: onRight ? end - edge.left : pane.width - edge.right - place.x,
    side: onRight ? ("right" as const) : ("left" as const),
  };
}

function SlotName(props: {
  readonly hostClient: HostClient;
  readonly showProfile: boolean;
  readonly slot: Slot;
}): ReactNode {
  return (
    <AppText maxFontSizeMultiplier={controlFontScaleLimit} numberOfLines={1} role="secondaryMedium">
      {useSlotWords(props)}
    </AppText>
  );
}

const pinThis = "Pin this tab";

function useSlotWords(props: {
  readonly hostClient: HostClient;
  readonly showProfile: boolean;
  readonly slot: Slot;
}): string {
  const { hostClient, slot } = props;
  const place = usePlace(hostClient, slot.tabId);
  const standing = usePlaceStanding(hostClient, slot.tabId);
  return slot.kind === "pin" || place === undefined
    ? pinThis
    : pinWords(place, props.showProfile, standing);
}

function RaisedSlot(props: {
  readonly hostClient: HostClient;
  readonly index: number;
  readonly onPress: () => void;
  /** The finger is on it: let go now and it opens. */
  readonly over: boolean;
  readonly place: ReturnType<typeof pinTilePlace>;
  readonly selected: boolean;
  readonly showProfile: boolean;
  readonly size: number;
  readonly slot: Slot;
  readonly under: SharedValue<number>;
}): ReactNode {
  const { hostClient, index, over, size, slot, under } = props;
  const words = useSlotWords(props);
  const grown = useAnimatedStyle(() => ({
    transform: [{ scale: withSpring(under.value === index ? 1.14 : 1, growSpring) }],
  }));
  return (
    <Animated.View style={[styles.slot, props.place, over && styles.slotOver, grown]}>
      <Pressable
        accessibilityLabel={words}
        accessibilityRole="button"
        accessibilityState={{ selected: props.selected }}
        onPress={props.onPress}
        style={({ pressed }) => pressed && styles.pressed}
        testID={slot.kind === "pin" ? "raised-pin-this" : `raised-pin:${slot.tabId}`}
      >
        {slot.kind === "pin" ? (
          <View style={[styles.offer, { height: size, width: size }]}>
            <Symbol name="pin" size={18} tint={color.textSoft} weight="medium" />
          </View>
        ) : (
          <PinTile
            hostClient={hostClient}
            selected={props.selected}
            showProfile={props.showProfile}
            size={size}
            tabId={slot.tabId}
          />
        )}
        {over ? <View pointerEvents="none" style={styles.lit} /> : null}
      </Pressable>
    </Animated.View>
  );
}

const growSpring = { dampingRatio: 0.8, duration: 260 } as const;
const labelGap = space[10];
const labelHeight = 36;
/** Less room than this beside the glass and the name goes under it instead. */
const leastLabel = 140;

const styles = StyleSheet.create({
  label: { position: "absolute" },
  labelGlass: {
    alignItems: "center",
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: bottomBarRim,
    flexDirection: "row",
    minHeight: labelHeight,
    paddingHorizontal: space[14],
  },
  lit: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(255, 255, 255, 0.14)",
    borderRadius: pinTileRadius,
  },
  offer: {
    alignItems: "center",
    borderColor: color.lineControl,
    borderRadius: pinTileRadius,
    borderStyle: "dashed",
    borderWidth: 1.5,
    justifyContent: "center",
  },
  pane: { flex: 1 },
  plate: { position: "absolute" },
  plateGlass: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    flex: 1,
    // A tile under the finger grows past the glass's edge.
    overflow: "visible",
  },
  pressed: { opacity: 0.7 },
  scrim: { backgroundColor: color.scrimMedia, flex: 1 },
  slot: { position: "absolute" },
  slotOver: { zIndex: 1 },
});
