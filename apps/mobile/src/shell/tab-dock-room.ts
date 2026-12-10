import { createContext, use, useEffect, useLayoutEffect, useRef } from "react";
import { useAnimatedStyle, useSharedValue, type SharedValue } from "react-native-reanimated";
import { touchTarget } from "../theme.js";
import { bottomBarRim } from "./bottom-bar.js";

/**
 * What a root sees of the tab dock (`tab-dock.tsx`), which the shell draws over the stack's
 * pane: whether there is one and where it stands, the room its own bottom field keeps for it,
 * and how the dock's place for the root, pressed again, takes the root back to its start.
 */

export type TabDockDestination = "Home" | "Tabs";

/** Beside the field in the bottom row, or upright in the vertical bar's column. */
export type TabDockPlacement = "bar" | "rail";

/** Each place's square in the dock, a full touch target. */
export const tabDockItem = touchTarget;
/** The glass around the dock's items, inside its rim: the field's 48 points less the 44-point target, halved. */
export const tabDockInset = 2;
/** The dock's long side: two items, the glass at either end and its rim. */
export const tabDockLength = tabDockInset * 2 + tabDockItem * 2 + bottomBarRim * 2;

export interface TabDockRoom {
  readonly placement: TabDockPlacement;
  /** 1 while the dock is in view, 0 while it is away, moving between them on the UI thread. */
  readonly presence: SharedValue<number>;
  /** The trailing room a root's field keeps while the dock is in view: none on the rail. */
  readonly reserve: number;
  /**
   * 1 while the field keeps that room, 0 while it has the whole row. It follows `presence`,
   * except under a sheet or modal, where the dock is away and the field keeps its room.
   */
  readonly reserved: SharedValue<number>;
  readonly width: number;
  readonly height: number;
}

export const TabDockRoomContext = createContext<TabDockRoom | null>(null);

/**
 * The room a root's bottom field leaves at its trailing end for the dock, as an animated style
 * for the field (or what holds it) to wear: the dock's width and the gap before it while the
 * dock is in view, none as it leaves (the keyboard coming up), so the field grows into the room
 * the dock gave up in the same frames. A sheet over the root sends the dock away but not its room. `active` is false for every field that is not a root's own.
 */
export function useTabDockReserve(active: boolean) {
  const room = use(TabDockRoomContext);
  const away = useSharedValue(0);
  const reserved = room?.reserved ?? away;
  const reserve = active && room !== null ? room.reserve : 0;
  return useAnimatedStyle(() => ({ marginEnd: reserve * reserved.value }), [reserve]);
}

/**
 * How a root's own field tells the dock it is in use: called as the field takes focus (or opens
 * for anything else it does, such as dictating), it answers with the call that lets the dock come
 * back.
 */
export type TabDockYield = () => () => void;

export const TabDockYieldContext = createContext<TabDockYield | null>(null);

/**
 * The dock steps aside while `active`: a root's field is focused, or open for anything of its
 * own. It does not wait for the on-screen keyboard, which a hardware keyboard never shows, so the
 * field grows into the dock's room the moment it is in use and gives it back as it is let go.
 * Held through a layout effect, so the dock starts to leave in the same frame the field opens.
 */
export function useTabDockYield(active: boolean): void {
  const step = use(TabDockYieldContext);
  useLayoutEffect(() => {
    if (!active || step === null) return;
    return step();
  }, [active, step]);
}

/**
 * The room a root's resting field keeps for the dock, in points: what its own width loses while
 * the dock stands beside it. None on the rail, beside a docked sidebar, or for any other field.
 */
export function useTabDockKeptWidth(active: boolean): number {
  const room = use(TabDockRoomContext);
  return active && room !== null ? room.reserve : 0;
}

export interface TabDockScrollRegistry {
  readonly register: (destination: TabDockDestination, scrollToStart: () => void) => () => void;
}

export const TabDockScrollContext = createContext<TabDockScrollRegistry | null>(null);

/**
 * How a root goes back to its start when its own place in the dock is pressed again: Home to
 * the top of its question, Tabs to its foot, where the newest tabs are.
 */
export function useTabDockScroll(
  destination: TabDockDestination,
  scrollToStart: (() => void) | null,
): void {
  const registry = use(TabDockScrollContext);
  const latest = useRef(scrollToStart);
  latest.current = scrollToStart;
  const active = scrollToStart !== null;
  useEffect(() => {
    if (registry === null || !active) return;
    return registry.register(destination, () => latest.current?.());
  }, [active, destination, registry]);
}
