import { useNavigationState, useRoute } from "@react-navigation/native";
import { useSidebarDocked } from "../sidebar/sidebar-context.js";
import { homePlace, isTopLevel, type StackView } from "../top-level.js";

/**
 * Whether New task stands beside the Menu in the bar of the screen `key`: on every root but the new
 * task itself. A drill-in's bar leads with Back alone, and a docked sidebar has its own New task.
 */
export function barOffersNewTask(state: StackView, key: string, docked: boolean): boolean {
  const home = state.routes[0];
  if (docked || home?.name !== "Home" || !isTopLevel(state, key)) return false;
  return key !== home.key || homePlace(home) !== "NewTask";
}

/** The same, live: for the bar's own buttons and for a title that leaves them their room. */
export function useBarNewTask(): boolean {
  const { key } = useRoute();
  const docked = useSidebarDocked();
  return useNavigationState((state) => barOffersNewTask(state, key, docked));
}
