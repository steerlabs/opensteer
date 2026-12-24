import { useIsFocused } from "@react-navigation/native";
import { useSidebarVisible } from "../sidebar/sidebar-context.js";
import { usePaneInView } from "./pane.js";

/**
 * Whether the person has this pane in front of them: its screen is the one on top, its surface
 * draws it, and the sidebar is not over it. The one answer for what may only go on while they do,
 * such as reading a task or running the camera.
 */
export function useInFront(): boolean {
  const focused = useIsFocused();
  const inView = usePaneInView();
  const covered = useSidebarVisible();
  return focused && inView && !covered;
}
