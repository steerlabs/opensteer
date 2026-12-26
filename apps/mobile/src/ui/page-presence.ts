import { useIsFocused, useNavigationState, useRoute } from "@react-navigation/native";
import { useMemo } from "react";
import { Platform } from "react-native";
import { routesAbove, routeShown } from "../navigation-presentations.js";
import { useAppLifecyclePhase } from "./foreground.js";

/**
 * How a screen's page is with the person. A sheet over it takes its input but
 * not its picture; a screen over it takes its picture but not its viewer, so
 * showing it again needs nothing of the Host.
 */
export interface PagePresence {
  /** In front, in the foreground: it takes input and moves with the agent. */
  readonly interactive: boolean;
  /** Drawn where the person can see it, under a sheet as well. */
  readonly shown: boolean;
  /** Near the top of its stack while the app is visible: it keeps its viewer and its last picture. */
  readonly held: boolean;
}

/**
 * Each held page keeps one of the client's bounded browser targets, so only the
 * pages a few screens from the top keep theirs; a deeper one asks the Host again.
 */
const heldDepth = 4;

/** Whether this screen is the one in front, or drawn under the sheet that is. */
export function useScreenDrawn(): boolean {
  const focused = useIsFocused();
  const { key } = useRoute();
  const drawn = useNavigationState((state) => routeShown(state, key, Platform.OS));
  return focused || drawn;
}

export function useScreenPresence(): PagePresence {
  const focused = useIsFocused();
  const drawn = useScreenDrawn();
  const phase = useAppLifecyclePhase();
  const notBackground = phase !== "background";
  const { key } = useRoute();
  const near = useNavigationState((state) => (routesAbove(state, key) ?? 0) <= heldDepth);
  const shown = drawn && notBackground;
  const held = notBackground && (focused || near);
  const interactive = focused && phase === "active";
  return useMemo(() => ({ interactive, shown, held }), [interactive, shown, held]);
}
