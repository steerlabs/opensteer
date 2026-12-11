import type { NavigationAction } from "@react-navigation/native";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { sideMemory } from "./side-memory.js";
import { presentedFrom } from "./navigation-presentations.js";

/**
 * How a Home's one stack is shaped: `[Home, root?, ...drill-ins]`.
 *
 * A root is anything the sidebar opens: a new task (`Home` itself, always mounted at the bottom
 * with its draft), a task, a connected agent's view, Tabs, Done, Search, Automations, or the
 * Home's own page. Roots are beside one another, never one deeper than another: entering one
 * replaces whichever root stood over Home (`openTopLevel`), so there is nothing behind a root to
 * go back to. Its bar leads with the Menu, its swipe from the leading side opens the sidebar
 * where every other root is, switching between roots fades, and the sidebar marks the root in
 * front. Android's system Back from a root over Home returns to Home, the start of the app.
 *
 * Everything opened from inside a root — a task from Done or Search, a tab from the grid, a
 * subagent or a worker's task over its task, Settings, a step over Home — is a drill-in over it,
 * with the native Back and its swipe back to what it stands on, and nothing else leads its bar.
 * Sheets and modals over either leave the screen beneath them in charge.
 *
 * Whether a screen is a root is read from the stack's shape alone, never from how it got there,
 * so the Menu, the swipe, the transition, the dock and the sidebar's mark cannot disagree.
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

/** A screen the sidebar, the dock, a link or Home's Send opens over the mounted Home. */
export interface TopLevelTarget {
  readonly name: string;
  readonly params: object;
}

/**
 * The screens that are roots when they stand directly over Home. Deeper, the same screen is a
 * drill-in: a task opened from Done, a worker's task over the task that handed it out, one task's
 * automations from its menu. Enter one as a root through `openTopLevel`, never a push.
 */
export const rootNames: ReadonlySet<string> = new Set([
  "AgentView",
  "Deployment",
  "DoneTasks",
  "Schedules",
  "Tabs",
  "TaskSearch",
  "Thread",
]);

/** Where the root in front is: Home, or the root over it; null outside a Deployment's stack. */
export function topLevelIndex(state: StackView): 0 | 1 | null {
  if (state.routes[0]?.name !== "Home") return null;
  const above = state.routes[1];
  return above !== undefined && presentedFrom(state) !== 1 && rootNames.has(above.name) ? 1 : 0;
}

/** The root in front's route, or undefined outside a Deployment's stack. */
export function topLevelRoute<T extends StackRoute>(state: {
  readonly index: number;
  readonly routes: readonly T[];
}): T | undefined {
  const index = topLevelIndex(state);
  return index === null ? undefined : state.routes[index];
}

/** Whether the route `key` is the root in front: Menu-led, its swipe opening the sidebar. */
export function isTopLevel(state: StackView, key: string): boolean {
  return topLevelRoute(state)?.key === key;
}

/**
 * A root's own transition and gestures. Moving between roots fades rather than slides, each
 * being beside the others rather than deeper; there is nothing to swipe back to, as the swipe
 * opens the sidebar instead; and iOS's default fade is twice as long as a switch should be.
 */
export const topLevelScreenOptions: NativeStackNavigationOptions = {
  animation: "fade",
  animationDuration: 220,
  gestureEnabled: false,
  headerBackVisible: false,
};

/**
 * The one way into a root, from the sidebar, the dock, a link, Home's Send or a sheet the sidebar
 * opened: it replaces the root over Home, dropping any sheet over it, or returns to that root when
 * it is already in front. Null when there is nothing to do.
 */
export function openTopLevel(state: StackView, target: TopLevelTarget): NavigationAction | null {
  return sideMemory.enter(state, target);
}

/**
 * Enters `target` as a root from a screen's own navigation, from under a sheet too. False when
 * there was nothing to do: the root was already in front, or this is not a Home's stack.
 */
export function enterTopLevel(
  navigation: {
    readonly dispatch: (action: NavigationAction) => void;
    readonly getState: () => StackView | undefined;
  },
  target: TopLevelTarget,
): boolean {
  const state = navigation.getState();
  const action = state === undefined ? null : openTopLevel(state, target);
  if (action === null) return false;
  navigation.dispatch(action);
  return true;
}
