import { useScreenPresence } from "./page-presence.js";
import { useEffect, useId, useState, type ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { color } from "../theme.js";
import { useReduceMotion } from "./reduce-motion.js";

/**
 * Words that are happening now: the trace's live row, its Thinking line and
 * the turn's "Working" line. One of the transcript's two live marks (the
 * other is the caret on prose still arriving), so nothing else in a trace
 * moves to say it is under way.
 *
 * A slow band of light passes across the words, as on the web. The phone has
 * no way to clip a gradient to text, so it is drawn the other way round: the
 * words under it are drawn in full ink (`color.text`), and a veil of the
 * ground they stand on dims them to the trace's quiet ink everywhere but a
 * clear band that travels across. Over the bare ground the veil matches it and
 * cannot be seen, so only the words catch the light. Under Reduce Motion the
 * veil holds still, at the strength that leaves them in the trace's soft ink.
 */
export function Shimmer(props: {
  readonly active: boolean;
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
  /** What the words stand on, which the veil must match: the transcript's own ground unless said. */
  readonly ground?: string;
}): ReactNode {
  const reduceMotion = useReduceMotion();
  const [width, setWidth] = useState(0);
  const moving = useScreenPresence().shown && props.active && !reduceMotion && width > 0;
  const travel = useSharedValue(0);
  useEffect(() => {
    if (!moving) {
      cancelAnimation(travel);
      travel.value = 0;
      return;
    }
    travel.value = 0;
    travel.value = withRepeat(withTiming(1, { duration: pass, easing: Easing.linear }), -1);
    return () => cancelAnimation(travel);
  }, [moving, travel]);
  // The veil is three widths wide with its clear band at its middle: it starts
  // with the band off the words' left and ends with it off their right.
  const sweep = useAnimatedStyle(() => ({
    transform: [{ translateX: (travel.value * 2 - 2) * width }],
  }));
  const ground = props.ground ?? color.background;
  const gradientId = `shimmer-${useId().replace(/[^a-zA-Z0-9-]/gu, "")}`;
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={[styles.words, props.style]}
    >
      {props.children}
      {!props.active ? null : moving ? (
        <Animated.View pointerEvents="none" style={[styles.veil, { width: width * 3 }, sweep]}>
          <Svg height="100%" width="100%">
            <Defs>
              <LinearGradient id={gradientId} x1="0" x2="1" y1="0" y2="0">
                <Stop offset="0" stopColor={ground} stopOpacity={dim} />
                <Stop offset="0.4" stopColor={ground} stopOpacity={dim} />
                <Stop offset="0.5" stopColor={ground} stopOpacity={0} />
                <Stop offset="0.6" stopColor={ground} stopOpacity={dim} />
                <Stop offset="1" stopColor={ground} stopOpacity={dim} />
              </LinearGradient>
            </Defs>
            <Rect fill={`url(#${gradientId})`} height="100%" width="100%" />
          </Svg>
        </Animated.View>
      ) : (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: ground, opacity: reduceMotion ? still : dim },
          ]}
        />
      )}
    </View>
  );
}

/**
 * `dim` is the veil's strength that brings full ink down to the trace's quiet ink on the transcript's ground
 * (`text` to `muted`); `still`, the held veil under Reduce Motion, brings it to
 * the soft ink (`textSoft`) the web holds them in.
 */
const dim = 0.44;
const still = 0.16;
/** How long the band takes to cross, as on the web. */
const pass = 2_400;

const styles = StyleSheet.create({
  words: { flexShrink: 1, minWidth: 0, overflow: "hidden" },
  veil: { bottom: 0, left: 0, position: "absolute", top: 0 },
});
