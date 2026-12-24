import * as Haptics from "expo-haptics";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  ReduceMotion,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { color } from "../theme.js";
import { SidebarSwipeContext } from "./sidebar-context.js";
import { SidebarBackdrop, useSidebarStageStyle } from "./backdrop.js";
import {
  blend,
  drawerTravel,
  opensOnRelease,
  overpull,
  panelFade,
  settleTiming,
} from "./sidebar-motion.js";

export interface SidebarDrawerMethods {
  readonly close: () => void;
  readonly open: () => void;
}

/**
 * The UI thread owns the entire gesture and settle. The shell only hears when
 * coverage changes, so interruptions need no completion callback and dragging
 * does not rerender the stack. Menu, scrim, keyboard and navigation all use
 * the same interruptible movement as a release.
 */
export function SidebarDrawer(props: {
  /** The screen held stationary beneath the drawer's glass. */
  readonly children: ReactNode;
  /** Told when a gesture or visible drawer takes or releases the screen. */
  readonly onShownChanged: (shown: boolean) => void;
  readonly ref?: Ref<SidebarDrawerMethods>;
  /** The drawer's contents, given its progress, to bring in with it. */
  readonly renderPanel: (progress: SharedValue<number>) => ReactNode;
  /** The edge it comes from: the leading one. */
  readonly side: "left" | "right";
  /** Whether a swipe may open it; a swipe always closes it once it shows. */
  readonly swipeOpen: boolean;
  /** How wide the list stands: the window, or up to a fold nearer than its far side. */
  readonly width: number;
}): ReactNode {
  const { swipeOpen } = props;
  const width = Number.isFinite(props.width) ? Math.max(0, props.width) : 0;
  const sign = props.side === "left" ? 1 : -1;
  const travel = drawerTravel(width);
  // Keep the unresisted position even beyond fully open. Grabbing it mid-settle
  // needs no inverse of the rubber-band curve.
  const offset = useSharedValue(0);
  /** Where it rests or is heading: 1 open, 0 closed. */
  const target = useSharedValue(0);
  /** Whether a finger has it. */
  const held = useSharedValue(false);
  // Where a drag took hold of it, and how far the finger had come before the drag began.
  const origin = useSharedValue(0);
  const lead = useSharedValue(0);
  // Reanimated rebuilds a worklet when what it closes over changes, so none of these takes a
  // dependency list (which native ignores, with a warning).
  const progress = useDerivedValue(() => Math.min(1, Math.max(0, offset.value / travel)));

  // A closing drawer gives touches and accessibility back on the frame the list
  // disappears. A finger or a pending open keeps ownership across that boundary.
  // Reconfiguring pan's direction waits until the finger lets go, avoiding a
  // mid-drag handler reset on frame 1.
  const [shown, setShown] = useState(false);
  const [bothWays, setBothWays] = useState(false);
  const onCoverChanged = useCallback((covering: boolean, dragging: boolean) => {
    setShown(covering);
    if (!dragging) setBothWays(covering);
  }, []);
  useAnimatedReaction(
    () => {
      const dragging = held.value;
      const covering = dragging || target.value === 1 || progress.value > panelFade.start;
      return (covering ? 1 : 0) | (dragging ? 2 : 0);
    },
    (state, previous) => {
      if (state !== previous) {
        scheduleOnRN(onCoverChanged, (state & 1) !== 0, (state & 2) !== 0);
      }
    },
  );
  const tell = useEffectEvent((next: boolean) => props.onShownChanged(next));
  useEffect(() => tell(shown), [shown]);

  const settle = useCallback(
    (show: boolean, velocity: number) => {
      "worklet";
      target.value = show ? 1 : 0;
      const end = show ? travel : 0;
      const remaining = end - offset.value;
      if (remaining === 0) {
        // A press may reverse a settle before its first frame.
        cancelAnimation(offset);
        return;
      }
      offset.value = withTiming(end, {
        ...settleTiming(remaining, travel, velocity),
        reduceMotion: ReduceMotion.System,
      });
    },
    [offset, target, travel],
  );

  // A new width — a rotation, a fold — puts the drawer where it was heading, at the new reach. A
  // finger keeps hold of it.
  useEffect(() => {
    scheduleOnUI(() => {
      "worklet";
      if (held.value) return;
      cancelAnimation(offset);
      offset.value = target.value === 1 ? travel : 0;
    });
  }, [held, offset, target, travel]);

  // On screens without swipe-to-open, mount the glass before the first movement.
  // A close or a gesture can take over while that frame is pending.
  const ready = shown || swipeOpen;
  const open = useCallback(() => {
    scheduleOnUI(() => {
      "worklet";
      if (held.value || target.value === 1) return;
      if (ready) {
        settle(true, 0);
        return;
      }
      // The glass can unmount before a close reaches zero. End that invisible
      // motion now so the first frame with glass can start the new reveal.
      offset.value = 0;
      target.value = 1;
    });
  }, [held, offset, ready, settle, target]);
  useEffect(() => {
    if (!ready) return;
    const frame = requestAnimationFrame(() =>
      scheduleOnUI(() => {
        "worklet";
        if (!held.value && target.value === 1 && offset.value === 0) settle(true, 0);
      }),
    );
    return () => cancelAnimationFrame(frame);
  }, [held, offset, ready, settle, target]);
  // Navigation can close the drawer mid-drag. A later release must leave it closed.
  const close = useCallback(() => {
    scheduleOnUI(() => {
      "worklet";
      if (!held.value && target.value === 0) return;
      held.value = false;
      settle(false, 0);
    });
  }, [held, settle, target]);
  useImperativeHandle(props.ref, () => ({ close, open }), [close, open]);

  const opened = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Soft).catch(() => undefined);
  }, []);
  // A finger lets go once per hold: as it deactivates, with its speed, or — if the gesture ended
  // without passing through there (cancelled by the system, its handler reconfigured, its view
  // gone) — as it finalizes, which every gesture does, from where the finger left it.
  const letGo = useCallback(
    (velocity: number) => {
      "worklet";
      if (!held.value) return;
      held.value = false;
      const show = opensOnRelease(offset.value, travel, velocity);
      if (show && target.value === 0) scheduleOnRN(opened);
      settle(show, velocity);
    },
    [held, offset, opened, settle, target, travel],
  );
  const pan = usePanGesture({
    // Closed, only toward the far side; once it shows (and no finger holds it), either way,
    // so a moving drawer can be caught and thrown back without reconfiguring mid-drag.
    activeOffsetX: bothWays ? bothOffsetX : sign * activation,
    enabled: shown || swipeOpen,
    failOffsetY,
    onActivate: (event) => {
      "worklet";
      if (!Number.isFinite(event.translationX)) return;
      cancelAnimation(offset);
      held.value = true;
      origin.value = offset.value;
      lead.value = event.translationX;
    },
    onUpdate: (event) => {
      "worklet";
      if (!held.value) return;
      const pulled = origin.value + (event.translationX - lead.value) * sign;
      if (Number.isFinite(pulled)) offset.value = Math.max(0, pulled);
    },
    onDeactivate: (event) => {
      "worklet";
      letGo(event.canceled || !Number.isFinite(event.velocityX) ? 0 : event.velocityX * sign);
    },
    onFinalize: () => {
      "worklet";
      letGo(0);
    },
  });

  // Named to the screen once: a gesture is its tag, which stays while how it is set up changes.
  const [swipe] = useState(pan);

  const stageBlur = useSidebarStageStyle(progress);
  // The list where the finger has it: as far in as the drawer is open, and a little past open
  // while it is pulled there. Closed, it is not drawn at all, so the screen costs nothing more.
  const panelStyle = useAnimatedStyle(() => {
    const distance = offset.value - travel;
    const slide = distance > 0 ? overpull(distance) : distance;
    return {
      opacity: blend(progress.value, panelFade.start, panelFade.end),
      transform: [{ translateX: sign * slide }],
    };
  });

  const stage = <SidebarSwipeContext value={swipe}>{props.children}</SidebarSwipeContext>;
  return (
    <GestureDetector gesture={pan}>
      <View style={styles.root}>
        {/* Keep the live screen stationary inside a single non-collapsing native host: scaling or
            shifting an ancestor of Pane/ScreenStack corrupts UIKit and Android safe-area/bar
            geometry, and toggling accessibility props on a collapsable wrapper reparents the
            stack in Fabric on open and close. */}
        <Animated.View
          accessibilityElementsHidden={shown}
          collapsable={false}
          importantForAccessibility={shown ? "no-hide-descendants" : "auto"}
          style={[styles.stage, stageBlur]}
          testID="sidebar-drawer-stage"
        >
          {Platform.OS === "android" ? (
            // TalkBack walked the screen behind an open drawer with the hiding set only on this
            // Reanimated view, whose animated style Reanimated commits from the UI thread. A plain
            // React Native view that is always there (never collapsed, so the stack is never
            // reparented) carries the hiding on Android as well, and takes no focus itself.
            <View
              collapsable={false}
              focusable={false}
              importantForAccessibility={shown ? "no-hide-descendants" : "auto"}
              style={styles.stage}
            >
              {stage}
            </View>
          ) : (
            stage
          )}
        </Animated.View>
        <SidebarBackdrop progress={progress} ready={ready} />
        {/* Beyond a list that stops at a fold, the glass over the screen closes it too. */}
        <Pressable
          accessible={false}
          onPress={close}
          pointerEvents={shown ? "auto" : "none"}
          style={styles.fill}
          testID="sidebar-drawer-scrim"
        />
        {/* Closed, the list over nothing is out of reach of a screen reader too, not only clear:
            VoiceOver would otherwise walk its rows over the screen. */}
        <Animated.View
          accessibilityElementsHidden={!shown}
          accessibilityViewIsModal={shown}
          importantForAccessibility={shown ? "auto" : "no-hide-descendants"}
          pointerEvents={shown ? "auto" : "none"}
          style={[
            styles.panel,
            props.side === "left" ? styles.left : styles.right,
            { width },
            panelStyle,
          ]}
          testID="sidebar-drawer-panel"
        >
          {props.renderPanel(progress)}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

/** How far a finger moves sideways before the drawer takes the swipe; a scroller's slop is less. */
const activation = 16;
/** How far a finger may stray up or down first: past it the swipe is a scroll. */
const verticalTolerance = 14;
const bothOffsetX: [number, number] = [-activation, activation];
const failOffsetY: [number, number] = [-verticalTolerance, verticalTolerance];

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill },
  left: { left: 0 },
  panel: { bottom: 0, position: "absolute", top: 0 },
  right: { right: 0 },
  root: { backgroundColor: color.background, flex: 1, overflow: "hidden" },
  stage: { flex: 1 },
});
