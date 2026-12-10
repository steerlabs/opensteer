import type { HostClient } from "@opensteer/client/host";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { I18nManager, Pressable, StyleSheet, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useMenuAttention } from "../navigation-header.js";
import { attentionPhrase } from "../ui/attention-phrase.js";
import { color, radius } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { useSelectedHostClient } from "../ui/mobile-client-context.js";
import { duration } from "../ui/motion.js";
import { useContentInsets } from "../ui/pane.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { bottomBarRim, useBottomBar, type BottomBar } from "./bottom-bar.js";
import { bottomBarGlyph } from "./bottom-bar-glyph.js";
import {
  tabDockInset as inset,
  tabDockItem as item,
  tabDockLength as length,
  TabDockRoomContext,
  TabDockScrollContext,
  TabDockYieldContext,
  type TabDockDestination,
  type TabDockPlacement,
  type TabDockRoom,
  type TabDockScrollRegistry,
  type TabDockYield,
} from "./tab-dock-room.js";
import { useTabsGlance } from "../tabs/use-tabs-at-work.js";

/**
 * The tab dock: Home (a new task) and Tabs, the Home's two places, as one small glass capsule that switches
 * between them.
 *
 * It costs no row of its own. On a phone it stands at the trailing end of the root's own bottom
 * field — the composer on Home, Search tabs on Tabs — at that field's height and baseline, and
 * the field keeps room for it (`useTabDockReserve`). Beside iPhone Duo's vertical bar it stands
 * upright in that bar's column instead, its foot level with the field's, and the field keeps no
 * room. Where the sidebar is docked as a column its rows are the way between the two and there
 * is no dock at all.
 *
 * It is drawn once, by the shell, over the stack's pane rather than by each root: switching roots
 * fades one root into the other under a dock that stays put. It is there only while a root is the
 * screen in front with nothing presented over it, no field of that root is in use
 * (`useTabDockYield`) and the keyboard is down, so a task, a tab and everything else drilled into
 * use the whole screen, and a field being written in has the whole row. It leaves and returns with
 * a short fade and a small move, on the UI thread, and the field beside it grows and shrinks with
 * it in the same frames.
 *
 * A sheet or modal over a root sends the dock away but leaves the field's room as it was. Android
 * builds sheets inside the stack's own view, so a dock left there would stand over the sheet and
 * take its taps; the field, though, rests under the sheet unchanged, and the dock fades back into
 * the room it kept when the sheet closes rather than the field shrinking to make room again.
 *
 * A press answers in the frame the finger lifts: the pill sets off and the glyphs change at once,
 * and the switch itself, which builds the other root, starts on the next frame. The pill's spring
 * runs on the UI thread, so the work of building that root never holds it, and the stack's
 * crossfade catches up beneath a dock already there.
 *
 * A place's dot says what is happening in the other place only: a task asking something while
 * Tabs is in front, an agent at work in Tabs while Home is. Home's own Menu opens the sidebar,
 * where the task that asks says so in its row.
 */

export type { TabDockDestination, TabDockPlacement } from "./tab-dock-room.js";

/**
 * The stack's pane with the dock over it. `current` is the root in front, sheets aside, or null
 * on any other screen; `covered` says a sheet or modal is presented over it; `placement` is null
 * where the sidebar is docked and there is no dock. `onSelect` switches to the other root and says
 * whether it did.
 */
export function TabDockLayer(props: {
  readonly children: ReactNode;
  readonly covered: boolean;
  readonly current: TabDockDestination | null;
  readonly onSelect: (destination: TabDockDestination) => boolean;
  readonly placement: TabDockPlacement | null;
}): ReactNode {
  const bar = useBottomBar();
  const keyboard = useKeyboardVisible();
  const { placement } = props;
  // How many of the root's fields are in use; the dock is away while any is.
  const [yields, setYields] = useState(0);
  const stepAside = useCallback<TabDockYield>(() => {
    setYields((count) => count + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      setYields((count) => count - 1);
    };
  }, []);
  const resting = placement !== null && props.current !== null && yields === 0;
  // The keyboard a sheet raises is the sheet's own, so under one the field keeps its room.
  const kept = resting && (props.covered || !keyboard);
  const visible = resting && !props.covered && !keyboard;
  const presence = useSharedValue(visible ? 1 : 0);
  const reserved = useSharedValue(kept ? 1 : 0);
  useEffect(() => {
    // One motion each way, the field's edge travelling as the dock fades and sinks.
    presence.value = withTiming(visible ? 1 : 0, { duration: duration.enter, easing: dockEasing });
    reserved.value = withTiming(kept ? 1 : 0, { duration: duration.enter, easing: dockEasing });
  }, [kept, presence, reserved, visible]);
  const room = useMemo<TabDockRoom | null>(
    () =>
      placement === null
        ? null
        : {
            height: placement === "bar" ? bar.height : length,
            placement,
            presence,
            reserve: placement === "bar" ? length + bar.gap : 0,
            reserved,
            width: placement === "bar" ? length : bar.height,
          },
    [bar.gap, bar.height, placement, presence, reserved],
  );
  const scrollers = useRef(new Map<TabDockDestination, () => void>());
  const registry = useMemo<TabDockScrollRegistry>(
    () => ({
      register: (destination, scrollToStart) => {
        scrollers.current.set(destination, scrollToStart);
        return () => {
          if (scrollers.current.get(destination) === scrollToStart)
            scrollers.current.delete(destination);
        };
      },
    }),
    [],
  );
  const { current, onSelect } = props;
  // The place pressed, shown in front until the stack reaches it. Any move of the stack's own
  // lets it go, so only the stack ever says where a later moment stands.
  const [chosen, setChosen] = useState<TabDockDestination | null>(null);
  const [followed, setFollowed] = useState(current);
  if (current !== followed) {
    setFollowed(current);
    setChosen(null);
  }
  const shown = chosen ?? current;
  // The switch waiting for the next frame; a second press before it replaces it.
  const pending = useRef<number | null>(null);
  const hold = useCallback(() => {
    if (pending.current === null) return;
    cancelAnimationFrame(pending.current);
    pending.current = null;
  }, []);
  useEffect(() => hold, [hold]);
  const select = useCallback(
    (destination: TabDockDestination) => {
      if (destination === shown) {
        if (destination === current) scrollers.current.get(destination)?.();
        return;
      }
      void Haptics.selectionAsync();
      hold();
      if (destination === current) {
        setChosen(null);
        return;
      }
      setChosen(destination);
      // This frame is the dock's alone; building the other root starts on the next.
      pending.current = requestAnimationFrame(() => {
        pending.current = null;
        if (!onSelect(destination)) setChosen(null);
      });
    },
    [current, hold, onSelect, shown],
  );
  return (
    <TabDockScrollContext value={registry}>
      <TabDockYieldContext value={stepAside}>
        <TabDockRoomContext value={room}>
          {props.children}
          {room === null ? null : (
            <TabDock bar={bar} current={shown} onSelect={select} room={room} visible={visible} />
          )}
        </TabDockRoomContext>
      </TabDockYieldContext>
    </TabDockScrollContext>
  );
}

function TabDock(props: {
  readonly bar: BottomBar;
  readonly current: TabDockDestination | null;
  readonly onSelect: (destination: TabDockDestination) => void;
  readonly room: TabDockRoom;
  readonly visible: boolean;
}): ReactNode {
  const { bar, room } = props;
  const rail = room.placement === "rail";
  const insets = useContentInsets();
  const rtl = I18nManager.isRTL;
  // The vertical bar is a physical edge, on whichever side the larger inset is.
  const barOnRight = insets.right >= insets.left;
  const column = Math.max(insets.left, insets.right);
  const place = rail
    ? {
        bottom: bar.bottom,
        ...(barOnRight
          ? { right: (column - room.width) / 2 }
          : { left: (column - room.width) / 2 }),
      }
    : { bottom: bar.bottom, end: bar.margin + (rtl ? bar.left : bar.right) };
  // The last root shown keeps its mark while the dock is away, so it returns where it left.
  // Taken up as the root changes, in the same render, so the new root's mark is never a frame late.
  const [marked, setMarked] = useState<TabDockDestination>(props.current ?? "Home");
  if (props.current !== null && props.current !== marked) setMarked(props.current);
  const presence = room.presence;
  // Away, the dock sinks a little toward the edge it stands at: down in the bar, out to the side
  // on the rail.
  const shift = 8;
  const away = rail ? (barOnRight ? shift : -shift) : shift;
  const arrive = useAnimatedStyle(() => ({
    opacity: presence.value,
    transform: rail
      ? [{ translateX: (1 - presence.value) * away }]
      : [{ translateY: (1 - presence.value) * away }],
  }));
  const index = marked === "Home" ? 0 : 1;
  const offset = useSharedValue(index * item);
  useEffect(() => {
    offset.value = withSpring(index * item, pillSpring);
  }, [index, offset]);
  const direction = rail ? 1 : rtl ? -1 : 1;
  const slide = useAnimatedStyle(() => ({
    transform: rail ? [{ translateY: offset.value }] : [{ translateX: offset.value * direction }],
  }));
  const hostClient = useSelectedHostClient();
  const asking = useMenuAttention();
  const tabs = {
    current: marked === "Tabs",
    icon: marked === "Tabs" ? "square.fill.on.square.fill" : "square.on.square",
    onPress: () => props.onSelect("Tabs"),
    testID: "tab-dock-tabs",
  } as const;
  return (
    <Animated.View
      accessibilityElementsHidden={!props.visible}
      importantForAccessibility={props.visible ? "auto" : "no-hide-descendants"}
      pointerEvents={props.visible ? "box-none" : "none"}
      style={[styles.dock, place, { height: room.height, width: room.width }, arrive]}
      testID="tab-dock"
    >
      <GlassSurface
        interactive
        shape="capsule"
        style={[styles.glass, { height: room.height, width: room.width }]}
        tint={color.floatTint}
      >
        <View accessibilityRole="tablist" style={[styles.items, rail ? styles.column : styles.row]}>
          <Animated.View
            pointerEvents="none"
            style={[styles.pill, rail ? styles.pillRail : styles.pillBar, slide]}
            testID="tab-dock-pill"
          />
          <DockItem
            current={marked === "Home"}
            icon={marked === "Home" ? "house.fill" : "house"}
            label={homeLabel(asking)}
            mark={asking > 0 && marked !== "Home" ? color.amber : null}
            onPress={() => props.onSelect("Home")}
            testID="tab-dock-home"
          />
          {hostClient === null ? (
            <DockItem {...tabs} label="Tabs" mark={null} />
          ) : (
            <TabsDockItem {...tabs} hostClient={hostClient} />
          )}
        </View>
      </GlassSurface>
    </Animated.View>
  );
}

/** What a screen reader says for Home: its name and, while any task asks something, how many. */
export function homeLabel(asking: number): string {
  return asking === 0 ? "Home" : `Home, ${attentionPhrase(asking)}`;
}

interface DockItemProps {
  readonly current: boolean;
  readonly icon: SFSymbolName;
  readonly label: string;
  /** A small dot on the glyph's corner, in the colour of what is happening there; null for none. */
  readonly mark: string | null;
  readonly onPress: () => void;
  readonly testID: string;
}

/**
 * Tabs, with the acting dot while an agent works in any open tab and Tabs is not in front, as
 * the cards each say once it is.
 */
function TabsDockItem(
  props: Omit<DockItemProps, "label" | "mark"> & { readonly hostClient: HostClient },
): ReactNode {
  const { hostClient, ...item } = props;
  const working = useTabsGlance(hostClient).working > 0;
  return (
    <DockItem
      {...item}
      label={working ? "Tabs, an agent is working" : "Tabs"}
      mark={working && !item.current ? color.green : null}
    />
  );
}

function DockItem(props: DockItemProps): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="tab"
      accessibilityState={{ selected: props.current }}
      onPress={props.onPress}
      style={({ pressed }) => [styles.item, pressed && !props.current && styles.pressed]}
      testID={props.testID}
    >
      <Symbol
        name={props.icon}
        size={bottomBarGlyph.size}
        tint={props.current ? color.text : color.muted}
        weight={bottomBarGlyph.weight}
      />
      {props.mark === null ? null : (
        <View
          style={[styles.mark, { backgroundColor: props.mark }]}
          testID={`${props.testID}-mark`}
        />
      )}
    </Pressable>
  );
}

/** Arriving and leaving decelerate into place, as the system's own bars do. */
const dockEasing = Easing.out(Easing.cubic);

/** The pill settles on a spring that stops without a visible bounce, as a sent bubble does. */
const pillSpring = { dampingRatio: 0.84, duration: 360 } as const;

/** The lighter ground under the place in front: a step up from the glass, never the accent. */
const pillGround = "rgba(255, 255, 255, 0.1)";

const styles = StyleSheet.create({
  column: { flexDirection: "column" },
  dock: { position: "absolute" },
  glass: {
    borderColor: color.lineStrong,
    borderRadius: radius.full,
    borderWidth: bottomBarRim,
    overflow: "hidden",
  },
  item: {
    alignItems: "center",
    borderRadius: radius.full,
    height: item,
    justifyContent: "center",
    width: item,
  },
  items: { flex: 1, padding: inset },
  // Over the glyph's top trailing corner, clear of its strokes.
  mark: {
    borderColor: color.surfaceElevated,
    borderRadius: radius.full,
    borderWidth: 1.5,
    height: 9,
    end: 9,
    position: "absolute",
    top: 9,
    width: 9,
  },
  pill: {
    backgroundColor: pillGround,
    borderRadius: radius.full,
    height: item,
    position: "absolute",
    width: item,
  },
  pillBar: { start: inset, top: inset },
  pillRail: { left: inset, top: inset },
  pressed: { opacity: 0.6 },
  row: { flexDirection: "row" },
});
