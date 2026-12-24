import { memo, useEffect, type ReactNode } from "react";
import { I18nManager, StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { space } from "../theme.js";
import { useAppForeground } from "../ui/foreground.js";
import { usePageTone } from "./page-tone.js";

/**
 * A short light running along a toolbar capsule's bottom edge: blue while a
 * page loads, as Safari's does, green while an agent acts in the tab. Under Reduce
 * Motion it holds still across the edge, which still says the same thing.
 *
 * Determinate progress animates purely on the UI thread via GPU `scaleX` (zero Yoga layout
 * thrashing) and indeterminate progress via `translateX` against a SharedValue track width.
 */
export const ActivityLine = memo(function ActivityLine(props: {
  readonly tone: "acting" | "loading";
  readonly progress?: number | null;
  readonly inset?: number | undefined;
}): ReactNode {
  const reduceMotion = useReducedMotion();
  const foreground = useAppForeground();
  const trackWidth = useSharedValue(0);
  const run = useSharedValue(0);
  const progress =
    props.tone === "loading" && props.progress != null
      ? Math.max(0, Math.min(1, props.progress))
      : null;
  const fill = useSharedValue(progress ?? 0);
  useEffect(() => {
    if (progress === null) {
      fill.value = 0;
      return;
    }
    fill.value =
      reduceMotion || !foreground
        ? progress
        : withTiming(progress, { duration: 160, easing: Easing.out(Easing.quad) });
  }, [fill, foreground, progress, reduceMotion]);
  const filled = useAnimatedStyle(() => ({
    transform: [{ scaleX: fill.value }],
  }));
  useEffect(() => {
    if (progress !== null || reduceMotion || !foreground) return;
    run.value = 0;
    run.value = withRepeat(
      withTiming(1, {
        duration: props.tone === "loading" ? 1100 : 1800,
        easing: Easing.inOut(Easing.quad),
      }),
      -1,
    );
    return () => cancelAnimation(run);
  }, [foreground, progress, props.tone, reduceMotion, run]);
  const light = useAnimatedStyle(() => ({
    transform: [{ translateX: (-0.38 + run.value * 1.38) * trackWidth.value }],
  }));
  const colors = usePageTone();
  const tint = props.tone === "loading" ? colors.loading : colors.standing.acting;
  const inset = props.inset ?? space[20];
  return (
    <View
      accessible={progress !== null}
      accessibilityRole="progressbar"
      accessibilityLabel={props.tone === "loading" ? "Loading page" : "Agent working"}
      accessibilityValue={
        progress === null ? undefined : { min: 0, max: 100, now: Math.round(progress * 100) }
      }
      onLayout={(event) => {
        trackWidth.value = event.nativeEvent.layout.width;
      }}
      pointerEvents="none"
      style={[styles.track, { end: inset, start: inset }]}
    >
      {progress !== null ? (
        <Animated.View
          testID="page-progress"
          style={[
            styles.light,
            styles.determinate,
            {
              backgroundColor: tint,
              transformOrigin: I18nManager.isRTL ? "right center" : "left center",
            },
            filled,
          ]}
        />
      ) : reduceMotion ? (
        <View style={[styles.light, { backgroundColor: tint, opacity: 0.6, width: "100%" }]} />
      ) : (
        <Animated.View
          style={[styles.light, styles.indeterminate, { backgroundColor: tint }, light]}
        />
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  determinate: { left: 0, right: 0 },
  indeterminate: { width: "38%" },
  light: { borderRadius: 2, bottom: 0, position: "absolute", top: 0 },
  track: {
    bottom: 1.5,
    height: 1.5,
    overflow: "hidden",
    position: "absolute",
  },
});
