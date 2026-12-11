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
import { Pressable, StyleSheet, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN, scheduleOnUI } from "react-native-worklets";
import { SidebarBackdrop, useSidebarStageStyle } from "./backdrop.js";
import {
  blend,
  drawerTravel,
  overpull,
  overpullFrom,
  release,
  reveal,
  sink,
  stretch,
} from "./sidebar-motion.js";

export interface SidebarDrawerMethods {
  readonly close: () => void;
  readonly open: () => void;
}

/**
 * The sidebar's drawer around the stack. It is not a panel beside the screen: it comes in over
 * the whole window, and the screen beneath sinks back, frosts and dims away under it
 * (`SidebarBackdrop`) while the list slides in on that glass. One pan on the UI thread drives all
 * of it: the list moves exactly as far as the finger does, so it is pulled rather than set off,
 * a release keeps the finger's speed, and a spring settles it without a bounce; opened from
 * Menu, with no finger to follow, it glides in and slows into place instead (`reveal`). It
 * replaces Gesture Handler's drawer, which only listens at a thin strip of the edge and drops a
 * fling's speed before its spring.
 *
 * Closed, a swipe toward the far side anywhere on the screen opens it, when `swipeOpen` allows:
 * the swipe asks for clear sideways intent, so a vertical scroll wins at once and a sideways
 * scroller in the screen (the suggestions under the composer, the composer's pieces) takes the
 * swipe before the drawer would. The list follows the finger across most of the window
 * (`drawerTravel`), and gives a little past open as a scroll view does at its end (`overpull`).
 * Let go, the release's speed carries it on, and it goes the way that lands past half way
 * (`release`); a throw goes the way it was thrown. Open, a swipe back anywhere closes it, as does
 * a tap on any of its empty ground. A swipe may also catch the drawer while it is still moving.
 *
 * Where the drawer is has one account, the UI thread's: how far across it is, where it rests or
 * is heading, and whether a finger has it. Whether it covers the screen — and so takes the
 * screen's touches, hides it from a screen reader and is told to the shell — is read from those
 * same values, never reported by the end of an animation or a gesture. An end can be cut short,
 * cancelled or never delivered; the drawer's own position cannot disagree with itself, so a
 * clear drawer can never keep the screen's touches, nor a drawn one let them through.
 *
 * The system's Reduce Motion setting makes every settle a jump to where it rests.
 */
export function SidebarDrawer(props: {
  /** The screen, given the drawer's progress from 0 (closed) to 1 (open). */
  readonly children: (progress: SharedValue<number>) => ReactNode;
  /** Told whenever the drawer starts or stops covering the screen: anything but closed at rest. */
  readonly onShownChanged: (shown: boolean) => void;
  /**
   * Whether the screen sinks back under the glass. Beside iPhone Duo's vertical bar, where UIKit
   * pins that bar and the screen's own bar items to the window, it stays where it is: a screen
   * moved under that bar would pull its Menu away from it.
   */
  readonly recede: boolean;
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
  const { recede, swipeOpen, width } = props;
  const sign = props.side === "left" ? 1 : -1;
  const travel = drawerTravel(width);
  // The drawer as the UI thread has it, the only account there is. Outside a drag, `offset` is
  // always at `target`'s end or on its way there.
  /** How far across it is, in points of `travel` (a little more while pulled past open). */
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

  // Anything but closed and at rest covers the screen: held, open or on its way open, or not yet
  // all the way back. Read from the drawer itself whenever those change, so it holds however a
  // drag or a settle ended. This thread keeps the answer for what only it can draw.
  const [shown, setShown] = useState(false);
  useAnimatedReaction(
    () => held.value || target.value === 1 || offset.value > 0,
    (covering, previous) => {
      if (covering !== previous) scheduleOnRN(setShown, covering);
    },
  );
  const tell = useEffectEvent((next: boolean) => props.onShownChanged(next));
  useEffect(() => tell(shown), [shown]);

  const settle = useCallback(
    (show: boolean, velocity: number) => {
      "worklet";
      target.value = show ? 1 : 0;
      offset.value = withSpring(show ? travel : 0, { ...spring, velocity });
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

  // Opened from Menu: no throw to keep, so the parts unfold one after another over the reveal's
  // curve rather than springing in together in the first frames.
  const unfold = useCallback(() => {
    "worklet";
    offset.value = withTiming(travel, revealTiming);
  }, [offset, travel]);
  // Glass is held wherever a swipe could open the drawer, and while it covers the screen;
  // anywhere else it is made as the drawer is asked for. Asked there, the drawer first covers the
  // screen without moving, and unfolds the frame after the glass is made, so it never frosts from
  // nothing. A close in that frame leaves nothing to unfold.
  const ready = shown || swipeOpen;
  const open = useCallback(() => {
    scheduleOnUI(() => {
      "worklet";
      if (held.value || target.value === 1) return;
      target.value = 1;
      if (ready) unfold();
    });
  }, [held, ready, target, unfold]);
  useEffect(() => {
    if (!ready) return;
    const frame = requestAnimationFrame(() =>
      scheduleOnUI(() => {
        "worklet";
        if (!held.value && target.value === 1 && offset.value === 0) unfold();
      }),
    );
    return () => cancelAnimationFrame(frame);
  }, [held, offset, ready, target, unfold]);
  // Closing a drawer already closed or on its way closed changes nothing: starting its spring
  // again from rest would stall the slide. A close takes the drawer even from a finger holding
  // it: the shell closes it only when what lies under it has changed — a choice, another screen,
  // the sidebar docking beside it — so it must not open again where the finger lets go. That
  // release, coming later, finds nothing held.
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
      // Where the throw would carry it, as a flick is read anywhere else on the system.
      const projected = offset.value + velocity * release.projection;
      const show =
        Math.abs(velocity) > release.flick ? velocity > 0 : projected > release.line * travel;
      if (show && target.value === 0) scheduleOnRN(opened);
      settle(show, velocity);
    },
    [held, offset, opened, settle, target, travel],
  );
  const pan = usePanGesture({
    // Closed, only toward the far side; once it shows, either way, so a moving drawer can be
    // caught and thrown back.
    activeOffsetX: shown ? [-activation, activation] : sign * activation,
    enabled: shown || swipeOpen,
    failOffsetY: [-verticalTolerance, verticalTolerance],
    onActivate: (event) => {
      "worklet";
      cancelAnimation(offset);
      held.value = true;
      // Caught past open, the finger takes hold of the pull that put it there, so it stays put.
      origin.value =
        offset.value > travel ? travel + overpullFrom(offset.value - travel) : offset.value;
      // The drawer starts from where it is, not from where the finger was before it moved.
      lead.value = event.translationX;
    },
    onUpdate: (event) => {
      "worklet";
      if (!held.value) return;
      const moved = (event.translationX - lead.value) * sign;
      const pulled = origin.value + moved;
      offset.value = pulled > travel ? travel + overpull(pulled - travel) : Math.max(0, pulled);
    },
    onDeactivate: (event) => {
      "worklet";
      letGo(event.canceled ? 0 : event.velocityX * sign);
    },
    onFinalize: () => {
      "worklet";
      letGo(0);
    },
  });

  // The screen sinks back under the glass and drifts away from the list in step with it, its
  // corners rounding off the window's as soon as it leaves them.
  const stageStyle = useAnimatedStyle(() => {
    if (!recede) return { borderRadius: 0, transform: [{ translateX: 0 }, { scale: 1 }] };
    const p = progress.value;
    const sunk = blend(p, 0, 1);
    return {
      borderRadius: sink.corner * stretch(p, 0, sink.cornerEnd),
      transform: [
        { translateX: sign * width * sink.shift * sunk },
        { scale: 1 - sink.scale * sunk },
      ],
    };
  });
  const stageBlur = useSidebarStageStyle(progress);
  // The list where the finger has it: as far in as the drawer is open, and a little past open
  // while it is pulled there. Closed, it is not drawn at all, so the screen costs nothing more.
  const panelStyle = useAnimatedStyle(() => ({
    opacity: offset.value > 0 ? 1 : 0,
    transform: [{ translateX: sign * (offset.value - travel) }],
  }));

  return (
    <GestureDetector gesture={pan}>
      <View style={styles.root}>
        <Animated.View style={[styles.stage, stageStyle, stageBlur]}>
          <View
            accessibilityElementsHidden={shown}
            importantForAccessibility={shown ? "no-hide-descendants" : "auto"}
            style={styles.fill}
          >
            {props.children(progress)}
          </View>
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
const revealTiming = {
  duration: reveal.duration,
  easing: Easing.bezier(...reveal.easing),
  reduceMotion: ReduceMotion.System,
} as const;

/**
 * Critically damped, so it settles without a bounce, and quick without snapping: a release at
 * rest lands in about a third of a second, and a thrown one keeps the speed it was thrown with.
 */
const spring = {
  damping: 38,
  mass: 1,
  overshootClamping: true,
  reduceMotion: ReduceMotion.System,
  stiffness: 360,
} as const;

const styles = StyleSheet.create({
  fill: { ...StyleSheet.absoluteFill },
  left: { left: 0 },
  panel: { bottom: 0, position: "absolute", top: 0 },
  right: { right: 0 },
  // What the screen sinks back from: a shade deeper than any page, at its rounded corners.
  root: { backgroundColor: "#000", flex: 1, overflow: "hidden" },
  stage: { borderCurve: "continuous", flex: 1, overflow: "hidden" },
});
