import { useEffect, type ReactNode } from "react";
import { StyleSheet } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import type { RailDock } from "../shell/rail-dock.js";
import { duration } from "../ui/motion.js";
import { space } from "../theme.js";
import type { RankedPlaceAgents } from "./place-agents.js";
import { ToolbarDock } from "./place-dock.js";

const railEasing = Easing.out(Easing.cubic);

/**
 * A place's controls in iPhone Duo's vertical-bar column, beside the place and never over it: a
 * page's history, over chat and Tabs in `TabDock`'s exact thumb spot across Home, Tabs, pages, Mac
 * apps and phones. Stays standing while the address bar collapses on scroll and yields smoothly
 * when a keyboard or address editor comes up.
 */
export function PlaceRail(props: {
  readonly here: RankedPlaceAgents;
  /** A page's own; over a Mac app or a phone the system's bar holds the way back. */
  readonly history?: ReactNode;
  readonly rail: RailDock;
  readonly shown: boolean;
}): ReactNode {
  const reduceMotion = useReducedMotion();
  const presence = useSharedValue(props.shown ? 1 : 0);
  useEffect(() => {
    presence.value = withTiming(props.shown ? 1 : 0, {
      duration: reduceMotion ? 0 : duration.enter,
      easing: railEasing,
    });
  }, [presence, props.shown, reduceMotion]);
  const { height: _height, ...place } = props.rail.frame;
  const away = props.rail.side === "right" ? 8 : -8;
  const animated = useAnimatedStyle(() => ({
    opacity: presence.value,
    transform: [{ translateX: (1 - presence.value) * away }],
  }));
  return (
    <Animated.View
      accessibilityElementsHidden={!props.shown}
      importantForAccessibility={props.shown ? "auto" : "no-hide-descendants"}
      pointerEvents={props.shown ? "box-none" : "none"}
      style={[styles.rail, place, animated]}
      testID="place-rail"
    >
      {props.history}
      <ToolbarDock axis="vertical" here={props.here} wide={false} />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  rail: { gap: space[8], position: "absolute" },
});
