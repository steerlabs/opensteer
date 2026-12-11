import { useEffect, type ReactNode } from "react";
import { StyleSheet, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { useReduceMotion } from "./reduce-motion.js";

/**
 * Words that are happening now: the trace's live row, its Thinking line and
 * the turn's "Working for" line. One of the transcript's two live marks (the
 * other is the caret on prose still arriving), so nothing else in a trace
 * moves to say it is under way. A slow, shallow sway of the words' strength,
 * on the UI thread, kept faint enough to read as light passing over the words
 * rather than as breathing; under Reduce Motion the words hold still and say
 * it alone.
 */
export function Shimmer(props: {
  readonly active: boolean;
  readonly children: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const reduceMotion = useReduceMotion();
  const moving = props.active && !reduceMotion;
  const strength = useSharedValue(1);
  useEffect(() => {
    if (!moving) {
      cancelAnimation(strength);
      strength.value = 1;
      return;
    }
    strength.value = withRepeat(
      withSequence(
        withTiming(faintest, { duration: sway, easing: Easing.inOut(Easing.sin) }),
        withTiming(1, { duration: sway, easing: Easing.inOut(Easing.sin) }),
      ),
      -1,
    );
    return () => {
      cancelAnimation(strength);
      strength.value = 1;
    };
  }, [moving, strength]);
  const animated = useAnimatedStyle(() => ({ opacity: strength.value }));
  return (
    <Animated.View style={[styles.words, props.style, animated]}>{props.children}</Animated.View>
  );
}

/** How faint the words grow, and how long each way of the sway takes. */
const faintest = 0.6;
const sway = 1_600;

const styles = StyleSheet.create({ words: { flexShrink: 1, minWidth: 0 } });
