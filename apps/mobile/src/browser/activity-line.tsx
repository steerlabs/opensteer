import { useEffect, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { color, space } from "../theme.js";
import { useAppForeground } from "../ui/foreground.js";

/**
 * A short light running along a toolbar capsule's bottom edge: blue while a
 * page loads, as Safari's does, green while an agent acts in the tab. Under Reduce
 * Motion it holds still across the edge, which still says the same thing.
 */
export function ActivityLine(props: {
  readonly inset?: number | undefined;
  readonly tone: "acting" | "loading";
}): ReactNode {
  const reduceMotion = useReducedMotion();
  const foreground = useAppForeground();
  const [track, setTrack] = useState(0);
  const run = useSharedValue(0);
  useEffect(() => {
    if (reduceMotion || !foreground) return;
    run.value = 0;
    run.value = withRepeat(
      withTiming(1, {
        duration: props.tone === "loading" ? 1100 : 1800,
        easing: Easing.inOut(Easing.quad),
      }),
      -1,
    );
    return () => cancelAnimation(run);
  }, [foreground, props.tone, reduceMotion, run]);
  const width = track * 0.38;
  const light = useAnimatedStyle(() => ({
    transform: [{ translateX: -width + run.value * (track + width) }],
  }));
  const tint = props.tone === "loading" ? color.blue : color.green;
  const inset = props.inset ?? space[20];
  return (
    <View
      onLayout={(event) => {
        const next = event.nativeEvent.layout.width;
        setTrack((current) => (current === next ? current : next));
      }}
      pointerEvents="none"
      style={[styles.track, { end: inset, start: inset }]}
    >
      {reduceMotion ? (
        <View style={[styles.light, { backgroundColor: tint, opacity: 0.6, width: "100%" }]} />
      ) : (
        <Animated.View style={[styles.light, { backgroundColor: tint, width }, light]} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  light: { borderRadius: 2, bottom: 0, position: "absolute", top: 0 },
  track: {
    bottom: 1.5,
    height: 1.5,
    overflow: "hidden",
    position: "absolute",
  },
});
