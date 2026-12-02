import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useNativeLayoutMetrics } from "./native-layout.js";

/**
 * Whether this screen has iOS's vertical bar (e.g., iPhone Duo). Reads UIKit's
 * `traitCollection.verticalBarEdge` via `NativeLayoutProvider` when available,
 * and falls back to one-sided safe-area inset detection before native metrics
 * arrive or in non-native environments.
 */
export function useVerticalBar(): boolean {
  const metrics = useNativeLayoutMetrics();
  const { left, right } = useSafeAreaInsets();
  if (metrics !== null) return metrics.verticalBarEdge !== "none";
  return Platform.OS === "ios" && left !== right;
}
