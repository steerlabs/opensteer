import { useNativeLayoutMetrics } from "./native-layout.js";

/** Whether this screen has iOS's vertical bar (iPhone Duo), as reported by UIKit. */
export function useVerticalBar(): boolean {
  const metrics = useNativeLayoutMetrics();
  return metrics !== null && metrics.verticalBarEdge !== "none";
}
