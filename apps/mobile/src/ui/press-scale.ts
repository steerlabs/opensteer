import { useCallback } from "react";
import { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";

/** Down quickly, as a key gives under a finger; back up on a spring that stops without a bounce. */
const give = { dampingRatio: 1, duration: 140 } as const;
const recover = { dampingRatio: 0.84, duration: 360 } as const;

/** How far a pressed surface sinks, as the materials' own pressed state has it. */
export const pressedScale = 0.97;

/**
 * A surface that gives under a finger: it sinks to `pressedScale` of its size while pressed and
 * comes back as it is let go, on the UI thread, as `material.platePressed` says a plate does. The
 * caller hands `onPressIn` and `onPressOut` to whatever is pressed and wears `style` on what
 * should move, which may be more than the press itself; one that moves for more than this reads
 * `pressed` (0 to 1) into its own one transform, since two styles' transforms on one view do not
 * combine.
 */
export function usePressScale() {
  const pressed = useSharedValue(0);
  const style = useAnimatedStyle(() => ({
    transform: [{ scale: 1 - (1 - pressedScale) * pressed.value }],
  }));
  const onPressIn = useCallback(() => {
    pressed.value = withSpring(1, give);
  }, [pressed]);
  const onPressOut = useCallback(() => {
    pressed.value = withSpring(0, recover);
  }, [pressed]);
  return { onPressIn, onPressOut, pressed, style };
}
