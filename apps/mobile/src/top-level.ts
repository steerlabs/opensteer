import type { NavigationAction } from "@react-navigation/native";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { sideMemory } from "./side-memory.js";
import { presentedFrom } from "./navigation-presentations.js";

/**
 * A Home's stack has two roots, the two places the tab dock switches between: Tasks (`Home`,
 * always mounted at the bottom with its draft) and Tabs, standing over it. A root leads its bar
 * with the Menu and owns the sidebar's edge swipe. Everything else — a task's thread, a tab
 * opened alone, Done, Search, the Home's own page — is a drill-in over one of them, with the
 * native Back and its swipe, and nothing else leads its bar.
 */

interface StackRoute {
  readonly key: string;
  readonly name: string;
  readonly params?: object | undefined;
}

/** As much of the stack's state as this reads. */
export interface StackView {
  readonly index: number;
  readonly routes: readonly StackRoute[];
}

/** A screen the sidebar, a link or the dock opens over the mounted Home. */
export interface TopLevelTarget {
  readonly name: string;
  readonly params: object;
}

/** Where the root in charge is: Home, or Tabs over it; null outside a Deployment's stack. */
export function topLevelIndex(state: StackView): 0 | 1 | null {
  if (state.routes[0]?.name !== "Home") return null;
  const above = state.routes[1];
  return above !== undefined && presentedFrom(state) !== 1 && above.name === "Tabs" ? 1 : 0;
}

/** The root in charge's route, or undefined outside a Deployment's stack. */
export function topLevelRoute<T extends StackRoute>(state: {
  readonly index: number;
  readonly routes: readonly T[];
}): T | undefined {
  const index = topLevelIndex(state);
  return index === null ? undefined : state.routes[index];
}

export function isTopLevel(state: StackView, key: string): boolean {
  return topLevelRoute(state)?.key === key;
}

/** Whether the screen in front, sheets aside, is a root, whose edge swipe may open the sidebar. */
export function sidebarSwipes(focused: StackRoute | undefined, state: StackView): boolean {
  return focused !== undefined && isTopLevel(state, focused.key);
}

/**
 * A root's own transition and gestures. Moving between the two fades rather than slides, being
 * beside the other rather than deeper; there is nothing to swipe back to; and iOS's default fade
 * is twice as long as a switch should be.
 */
export const topLevelScreenOptions: NativeStackNavigationOptions = {
  animation: "fade",
  animationDuration: 220,
  gestureEnabled: false,
  headerBackVisible: false,
};

/** An explicit destination from the sidebar, the dock or a link. */
export function openTopLevel(state: StackView, target: TopLevelTarget): NavigationAction | null {
  return sideMemory.enter(state, target);
}
