import type { HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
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
import { physicalSide } from "../ui/physical-edges.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { bottomBarRim, useBottomBar, type BottomBar } from "./bottom-bar.js";
import { bottomBarGlyph } from "./bottom-bar-glyph.js";
import { railDockFrame } from "./rail-dock.js";
import {
  tabDockInset as inset,
  tabDockItem as item,
  tabDockLength as length,
  TabDockRoomContext,
  TabDockScrollContext,
  TabDockYieldContext,
  type TabDockPlacement,
  type TabDockRoom,
  type TabDockScrollRegistry,
  type TabDockYield,
} from "./tab-dock-room.js";
import type { DockPlace, HomePlace } from "../top-level.js";
import { TabsHold, type TabsHoldActions } from "../tabs/pins.js";
import { useTabsGlance } from "../tabs/use-tabs-at-work.js";

/**
 * One glass switch shared by the new task, full-screen conversations and both
 * entrances to the Tabs grid. The native stack determines which pair is active.
 * Its bottom field reserves the trailing space while at rest. Beside iPhone
 * Duo's vertical bar the switch stands in that rail instead. A docked sidebar
 * already provides both destinations.
 *
 * Field focus, including a hardware keyboard, and the software keyboard each
 * yield the whole row to the composer. A presented sheet hides the switch but
 * keeps the underlying row still. This also keeps Android taps inside the sheet.
 */
export type { TabDockPlacement } from "./tab-dock-room.js";

export function TabDockLayer(props: {
  readonly children: ReactNode;
  readonly covered: boolean;
  readonly current: DockPlace | null;
  /** A pinned tab, chosen by holding Tabs. */
  readonly onOpenTab: (tabId: TabId) => void;
  readonly onSelect: (destination: DockPlace) => void;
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
  const scrollers = useRef(new Map<HomePlace, () => void>());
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
  const select = useCallback(
    (destination: DockPlace) => {
      // The place in front, pressed again, goes back to its start.
      if (destination === current) {
        if (destination !== "Thread")
          scrollers.current.get(destination === "ThreadTabs" ? "Tabs" : destination)?.();
        return;
      }
      void Haptics.selectionAsync();
      onSelect(destination);
    },
    [current, onSelect],
  );
  return (
    <TabDockScrollContext value={registry}>
      <TabDockYieldContext value={stepAside}>
        <TabDockRoomContext value={room}>
          {props.children}
          {room === null ? null : (
            <TabDock
              bar={bar}
              current={current}
              onOpenTab={props.onOpenTab}
              onSelect={select}
              room={room}
              visible={visible}
            />
          )}
        </TabDockRoomContext>
      </TabDockYieldContext>
    </TabDockScrollContext>
  );
}

function TabDock(props: {
  readonly bar: BottomBar;
  readonly current: DockPlace | null;
  readonly onOpenTab: (tabId: TabId) => void;
  readonly onSelect: (destination: DockPlace) => void;
  readonly room: TabDockRoom;
  readonly visible: boolean;
}): ReactNode {
  const { bar, room } = props;
  const rail = room.placement === "rail";
  const insets = useContentInsets();
  const rtl = I18nManager.isRTL;
  // The vertical bar is a physical edge, on whichever side the larger inset is.
  const side: "left" | "right" = insets.right >= insets.left ? "right" : "left";
  const barOnRight = side === "right";
  const column = barOnRight ? insets.right : insets.left;
  const railFrame = rail ? railDockFrame({ bottom: bar.bottom, column, rtl, side }) : null;
  const place =
    railFrame !== null
      ? {
          bottom: railFrame.bottom,
          ...(railFrame.start !== undefined ? { start: railFrame.start } : {}),
          ...(railFrame.end !== undefined ? { end: railFrame.end } : {}),
        }
      : rail
        ? {
            bottom: bar.bottom,
            ...physicalSide(side, (column - room.width) / 2, rtl),
          }
        : { bottom: bar.bottom, end: bar.margin + (rtl ? bar.left : bar.right) };
  // The last place shown keeps its mark while the dock is away, so it returns where it left.
  // Taken up as the place changes, in the same render, so the new mark is never a frame late.
  const [marked, setMarked] = useState<DockPlace>(props.current ?? "NewTask");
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
  const thread = marked === "Thread" || marked === "ThreadTabs";
  const taskSelected = marked === "NewTask" || marked === "Thread";
  const index = taskSelected ? 0 : 1;
  const offset = useSharedValue(index * item);
  useLayoutEffect(() => {
    offset.value = withSpring(index * item, pillSpring);
  }, [index, offset]);
  const direction = rail ? 1 : rtl ? -1 : 1;
  const slide = useAnimatedStyle(() => ({
    transform: rail ? [{ translateY: offset.value }] : [{ translateX: offset.value * direction }],
  }));
  const hostClient = useSelectedHostClient();
  const asking = useMenuAttention();
  const tabs = {
    current: !taskSelected,
    icon: !taskSelected ? "square.fill.on.square.fill" : "square.on.square",
    onPress: () => props.onSelect(thread ? "ThreadTabs" : "Tabs"),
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
            current={taskSelected}
            icon={taskSelected ? "bubble.left.fill" : "bubble.left"}
            label={taskLabel(thread, asking)}
            mark={asking > 0 && !taskSelected ? color.amber : null}
            onPress={() => props.onSelect(thread ? "Thread" : "NewTask")}
            testID="tab-dock-home"
          />
          {hostClient === null ? (
            <DockItem {...tabs} label="Tabs" mark={null} />
          ) : (
            <TabsDockItem
              {...tabs}
              hostClient={hostClient}
              onOpenTab={props.onOpenTab}
              rail={rail}
            />
          )}
        </View>
      </GlassSurface>
    </Animated.View>
  );
}

function taskLabel(thread: boolean, asking: number): string {
  const label = thread ? "Current task" : "New task";
  return asking === 0 ? label : `${label}, ${attentionPhrase(asking)}`;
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
 * the cards each say once it is. Held anywhere else, it raises the pinned tabs, which Tabs itself
 * already shows.
 */
function TabsDockItem(
  props: Omit<DockItemProps, "label" | "mark"> & {
    readonly hostClient: HostClient;
    readonly onOpenTab: (tabId: TabId) => void;
    readonly rail: boolean;
  },
): ReactNode {
  const { hostClient, onOpenTab, rail, ...item } = props;
  const working = useTabsGlance(hostClient).working > 0;
  const button = (actions?: TabsHoldActions) => (
    <DockItem
      {...item}
      {...actions}
      label={working ? "Tabs, an agent is working" : "Tabs"}
      mark={working && !item.current ? color.green : null}
    />
  );
  return (
    <TabsHold beside={rail} enabled={!item.current} front={null} onOpen={onOpenTab}>
      {button}
    </TabsHold>
  );
}

function DockItem(props: DockItemProps & TabsHoldActions): ReactNode {
  return (
    <Pressable
      accessibilityActions={props.accessibilityActions}
      accessibilityLabel={props.label}
      accessibilityRole="tab"
      accessibilityState={{ selected: props.current }}
      onAccessibilityAction={props.onAccessibilityAction}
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
