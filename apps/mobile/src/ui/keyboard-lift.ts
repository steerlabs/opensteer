import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import { useAnimatedStyle, type SharedValue } from "react-native-reanimated";

/** How far a bottom-docked bar moves from where it rests: negative as it rises over the keyboard. */
export function dockOffset(
  follow: boolean,
  height: number,
  progress: number,
  settle: number,
): number {
  "worklet";
  return (follow ? height : 0) + progress * settle;
}

/**
 * UI-thread keyboard lift shared by bottom-docked bars (Home's composer dock and Tabs' omnibox).
 * Returns the animated `translateY` style along with the underlying keyboard shared values for
 * worklets that size overlays above the bar in the same frames.
 */
export function useKeyboardLift(options: { readonly follow: boolean; readonly settle: number }): {
  readonly follow: boolean;
  readonly height: SharedValue<number>;
  readonly progress: SharedValue<number>;
  readonly settle: number;
  readonly style: ReturnType<typeof useAnimatedStyle>;
} {
  const { follow, settle } = options;
  const { height, progress } = useReanimatedKeyboardAnimation();
  const style = useAnimatedStyle(() => ({
    transform: [{ translateY: dockOffset(follow, height.value, progress.value, settle) }],
  }));
  return { follow, height, progress, settle, style };
}
