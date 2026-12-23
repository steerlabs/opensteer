import { createContext, useCallback, useEffect, useMemo, useRef } from "react";
import { I18nManager } from "react-native";
import { usePanGesture } from "react-native-gesture-handler";
import {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

export type Direction = -1 | 0 | 1;

/**
 * The tab a page is being swiped to, and the side it comes in from (1 the right), for the bar to
 * bring its address in with it.
 */
export const SwipeNextContext = createContext<{
  readonly id: string;
  readonly side: number;
} | null>(null);

/** Physical drag to logical tab order. A flick needs deliberate motion in the same direction. */
export function tabSwipeDirection(
  x: number,
  velocity: number,
  width: number,
  rtl: boolean,
): Direction {
  "worklet";
  if (!Number.isFinite(x) || width <= 0) return 0;
  const travel = Math.abs(x);
  const threshold = Math.min(104, Math.max(52, width * 0.22));
  const speed = Number.isFinite(velocity) ? Math.sign(x) * velocity : 0;
  if (speed < -500 || (travel < threshold && (travel < 18 || speed < 550))) return 0;
  const forward = rtl ? x > 0 : x < 0;
  return forward ? 1 : -1;
}

export function useTabSwipe(
  previous: string | undefined,
  next: string | undefined,
  width: number,
  onSwitch: (id: string) => void,
) {
  const offset = useSharedValue(0);
  const direction = useSharedValue<Direction>(0);
  const preview = useRef<((d: Direction) => void) | null>(null);
  const reduced = useReducedMotion();
  const rtl = I18nManager.isRTL;
  const latest = useRef({ previous, next, onSwitch });
  latest.current = { previous, next, onSwitch };
  const show = useCallback((d: Direction) => preview.current?.(d), []);
  const finish = useCallback(
    (id: string | null) => {
      const now = latest.current;
      if (id !== null && (id === now.previous || id === now.next) && preview.current)
        now.onSwitch(id);
      else {
        offset.value = 0;
        direction.value = 0;
        show(0);
      }
    },
    [direction, offset, show],
  );
  // Rotation, pairing or removal of a neighbour invalidates a gesture in progress.
  useEffect(() => {
    offset.value = 0;
    direction.value = 0;
    show(0);
  }, [direction, next, offset, previous, show, width]);
  return useMemo(
    () => ({ previous, next, width, offset, direction, show, preview, reduced, rtl, finish }),
    [previous, next, width, offset, direction, show, reduced, rtl, finish],
  );
}

export type TabSwipe = ReturnType<typeof useTabSwipe>;

/** Only the offset moves each frame. JS hears direction changes and a completed switch. */
export function useAddressSwipe(swipe: TabSwipe) {
  const { offset, direction, width, previous, next, rtl, reduced, show, finish } = swipe;
  const enabled = width > 0 && (previous !== undefined || next !== undefined);
  const gesture = usePanGesture({
    activeOffsetX: [-12, 12],
    enabled,
    failOffsetY: [-10, 10],
    maxPointers: 1,
    onUpdate: (event) => {
      "worklet";
      if (reduced) return;
      const x = event.translationX;
      const forward = rtl ? x > 0 : x < 0;
      const available = forward ? next : previous;
      const peek = available ? (forward ? 1 : -1) : 0;
      if (direction.value !== peek) {
        direction.value = peek;
        scheduleOnRN(show, peek);
      }
      const travel = Math.min(Math.abs(x), width);
      offset.value = Math.sign(x) * (available ? travel : Math.min(32, travel * 0.14));
    },
    onDeactivate: (event) => {
      "worklet";
      const move = event.canceled
        ? 0
        : tabSwipeDirection(event.translationX, event.velocityX, width, rtl);
      const id = move === 1 ? next : move === -1 ? previous : undefined;
      if (reduced) {
        if (id) scheduleOnRN(finish, id);
        return;
      }
      if (!id) {
        offset.value = withSpring(
          0,
          { damping: 30, stiffness: 360, overshootClamping: true },
          (done) => {
            if (done) scheduleOnRN(finish, null);
          },
        );
        return;
      }
      if (direction.value !== move) {
        direction.value = move;
        scheduleOnRN(show, move);
      }
      const target = move * (rtl ? 1 : -1) * width;
      const duration = 90 + 90 * Math.min(1, Math.abs(target - offset.value) / width);
      offset.value = withTiming(target, { duration }, (done) => {
        if (done) scheduleOnRN(finish, id);
      });
    },
  });
  // As far across its own room as the page is across the screen, so that the address beside it
  // stands where this one did as the page beside it does.
  const moved = useAnimatedStyle(() => ({
    transform: [{ translateX: `${width > 0 ? (offset.value / width) * 100 : 0}%` }],
  }));
  return { gesture, moved, enabled };
}
