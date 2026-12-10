import { Host, Rectangle } from "@expo/ui/swift-ui";
import { foregroundStyle } from "@expo/ui/swift-ui/modifiers";
import type { ReactNode } from "react";
import { StyleSheet } from "react-native";

/**
 * SwiftUI's own material, filling a transparent host: the system blurs whatever is drawn behind
 * it, the screen beneath the drawer included, and it exists on every iOS this app runs on.
 * `regular` rather than a thinner one because it also darkens what it blurs, which is what keeps
 * the list over it legible above a white page.
 */
export const backdropMaterialAvailable = true;

export function BackdropMaterial(): ReactNode {
  return (
    <Host colorScheme="dark" ignoreSafeArea="all" style={StyleSheet.absoluteFill}>
      <Rectangle modifiers={[foregroundStyle({ material: "regular", type: "material" })]} />
    </Host>
  );
}
