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
import { ToolbarGroup } from "./toolbar.js";

const railEasing = Easing.out(Easing.cubic);

/**
 * Upright Liquid Glass capsule at the foot of iPhone Duo's vertical-bar column:
 * More on top, Tabs below, matching `TabDock`'s exact thumb spot across Home,
 * Tabs and browser pages. Stays standing while the address bar collapses on
 * scroll and yields smoothly when a keyboard or address editor comes up.
 */
export function PageRail(props: {
  readonly more: ReactNode;
  readonly rail: RailDock;
  readonly shown: boolean;
  readonly tabs: ReactNode;
}): ReactNode {
  const reduceMotion = useReducedMotion();
  const presence = useSharedValue(props.shown ? 1 : 0);
  useEffect(() => {
    presence.value = withTiming(props.shown ? 1 : 0, {
      duration: reduceMotion ? 0 : duration.enter,
      easing: railEasing,
    });
  }, [presence, props.shown, reduceMotion]);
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
      style={[styles.rail, props.rail.frame, animated]}
      testID="page-rail"
    >
      <ToolbarGroup
        accessibilityLabel="Page controls"
        axis="vertical"
        style={{ height: props.rail.frame.height, width: props.rail.frame.width }}
      >
        {props.more}
        {props.tabs}
      </ToolbarGroup>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  rail: { position: "absolute" },
});
