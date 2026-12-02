import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { NativeScrollEdgeView } from "../../modules/native-layout/index.js";

/**
 * Wraps a screen's primary scroll view so UIKit binds `setContentScrollView(_:for: .top)`,
 * applies iOS 26/27's top scroll-edge blur (`topEdgeEffect = .soft`) while keeping
 * bottom/side edges clean, and bleeds the blur cleanly under iPhone Duo's vertical bar.
 * `soft`, not `automatic`: over this transcript iOS 27 resolves `automatic` to a hard
 * edge, a lighter band with a separator line under the bar, which makes the bar read as
 * a 116-point block even at rest.
 *
 * On Android or when running without the native iOS binary (e.g., Vitest), renders a
 * transparent flex pass-through container.
 */
export function ScrollEdgeSurface(props: {
  readonly children: ReactNode;
  readonly enabled?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly topEffect?: "automatic" | "soft" | "hard" | "hidden";
}): ReactNode {
  if (NativeScrollEdgeView === null || props.enabled === false) {
    return <View style={[styles.fill, props.style]}>{props.children}</View>;
  }
  return (
    <NativeScrollEdgeView
      enabled={props.enabled ?? true}
      style={[styles.fill, props.style]}
      topEffect={props.topEffect ?? "soft"}
    >
      {props.children}
    </NativeScrollEdgeView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
