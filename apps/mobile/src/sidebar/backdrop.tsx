import { useEffect, useState, type ReactNode } from "react";
import { AccessibilityInfo, Platform, StyleSheet, View, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import { color } from "../theme.js";
import { BackdropMaterial, backdropMaterialAvailable } from "./backdrop-material.js";
import { frost, stretch } from "./sidebar-motion.js";

/**
 * What the drawer arrives over: the screen beneath frosts and dims away as the drawer comes in,
 * following its progress on the UI thread, so a drag shows exactly as much as the finger has
 * pulled and Reduce Motion's jump to the end shows the end. The dim deepens in step with the
 * list sliding in, and the glass frosts a little ahead of it, fully by most of the way
 * (`sidebar-motion`): the first points of a swipe already soften the screen, and nothing is
 * finished before the finger is.
 *
 * How the screen is blurred is the one thing that differs by platform, without a native change:
 * - iOS: React Native's own `filter: blur` needs the SwiftUI filter feature flag, which this app
 *   does not turn on, so the screen cannot blur itself. SwiftUI's material can, from a host laid
 *   over the screen (`BackdropMaterial`); its opacity follows the drawer. Liquid Glass is not
 *   used: it is a material for floating controls, its opacity is not meant to be animated, and
 *   it exists only from iOS 26.
 * - Android 12 and later: the screen's own pane takes `filter: blur`, which React Native draws
 *   as a RenderEffect (`useSidebarStageStyle`). Earlier Android has no blur at all.
 * - With Reduce Transparency on, or no blur at all, only the dim is drawn.
 *
 * The dim is the ground's own colour. Its depth is what keeps the list legible over any screen,
 * a white page included. A blur alone darkens nothing, so without the material the dim goes to
 * 0.9: white beneath it becomes #212121, where the drawer's muted words still read at 4.7:1 and
 * its titles at 15:1. The dark material darkens what it blurs as well, so over it the dim can
 * stop at 0.72 and the screen beneath stays a presence rather than a wall.
 */
const dimOverMaterial = 0.72;
const dimAlone = 0.9;
/** How soft the screen goes on Android, as a CSS blur's standard deviation. */
const stageBlur = 12;

const androidBlur = Platform.OS === "android" && Number(Platform.Version) >= 31;

/** Whether the person asked the system for less transparency, kept current while it changes. */
function useReduceTransparency(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let live = true;
    void AccessibilityInfo.isReduceTransparencyEnabled().then((value) => {
      if (live) setReduced(value);
    });
    const subscription = AccessibilityInfo.addEventListener(
      "reduceTransparencyChanged",
      setReduced,
    );
    return () => {
      live = false;
      subscription.remove();
    };
  }, []);
  return reduced;
}

/**
 * The backdrop over the screen and under the drawer: the dim, and on iOS the material. It takes
 * no touches and nothing in it is read; the drawer isolates itself from what it covers.
 *
 * The material is held while the drawer can come (`ready`) — a screen a swipe opens it from, or
 * the drawer on its way — so a swipe's first frame already has glass to frost rather than
 * waiting a frame for it to be made. Fully clear it is not drawn at all; anywhere the drawer
 * cannot come, it is not there.
 */
export function SidebarBackdrop(props: {
  readonly progress: SharedValue<number>;
  readonly ready: boolean;
}): ReactNode {
  const { progress } = props;
  const reduceTransparency = useReduceTransparency();
  const material = backdropMaterialAvailable && !reduceTransparency;
  const depth = material ? dimOverMaterial : dimAlone;
  const dim = useAnimatedStyle(() => ({
    opacity: depth * Math.min(1, Math.max(0, progress.value)),
  }));
  const glass = useAnimatedStyle(() => ({ opacity: stretch(progress.value, 0, frost.end) }));
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
      testID="sidebar-backdrop"
    >
      {material && props.ready ? (
        <Animated.View style={[StyleSheet.absoluteFill, glass]}>
          <BackdropMaterial />
        </Animated.View>
      ) : null}
      <Animated.View style={[StyleSheet.absoluteFill, styles.dim, dim]} />
    </View>
  );
}

/**
 * The screen's own pane as the drawer covers it: blurred with the drawer's progress where the
 * platform blurs a view itself (Android 12 and later), and untouched elsewhere. Closed, it carries
 * no filter at all, so the pane draws as it always does.
 */
export function useSidebarStageStyle(progress: SharedValue<number>) {
  return useAnimatedStyle((): ViewStyle | Record<string, never> => {
    if (!androidBlur) return {};
    const amount = stretch(progress.value, 0, frost.end);
    return { filter: amount > 0.02 ? [{ blur: amount * stageBlur }] : [] };
  });
}

const styles = StyleSheet.create({
  dim: { backgroundColor: color.background },
});
