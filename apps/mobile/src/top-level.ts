import { StackActions, type NavigationAction } from "@react-navigation/native";
import { isRecord } from "@opensteer/shared/isRecord";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import {
  browserOrigin,
  homePlace,
  type HomePlace,
  type StackRoute,
  type StackView,
  type TopLevelTarget,
} from "./navigation-places.js";
import { sideMemory } from "./side-memory.js";
import { layoutRoute, presentedFrom } from "./navigation-presentations.js";

export { homePlace, type HomePlace, type StackView, type TopLevelTarget };

/**
 * The native stack keeps Home, an optional root and the screens opened from it.
 * The dock can open ThreadTabs directly over a Thread at any depth. The route below
 * the grid is the return address, including a task opened from Search or another task.
 *
 * A root is a place the sidebar opens: Home itself, always mounted at the bottom, a task, a
 * connected agent's view, Done, Automations, or the Home's own page. Roots are beside one
 * another, never one deeper than another: entering one replaces whichever root stood over Home
 * (`openTopLevel`), so there is nothing behind a root to go back to. Its bar leads with the Menu,
 * its swipe from the leading side opens the sidebar where every other root is, switching between
 * roots fades, and the sidebar marks the root in front. Android's system Back from a root over
 * Home returns to Home, the start of the app.
 *
 * Home is two places, which the tab dock switches between: a new task's composer, holding its
 * one unsent draft, and Tabs (`HomePlace`). Both are Home's own, kept by its own navigator
 * (`shell/home-places.tsx`) once shown, so moving between them builds nothing and loses neither
 * the draft nor where the grid was. The stack sees one Home either way; the place in front is
 * the Home route's own state. Tabs is a root as the new task is: the other roots replace it,
 * standing over the new task, and everything over Tabs is drilled into from it.
 *
 * Everything opened from inside a root — a task from Done or Search, a tab from the grid, a
 * subagent or a worker's task over its task, Settings, a step over Home — is a drill-in over it,
 * with the native Back and its swipe back to what it stands on, and nothing else leads its bar.
 * Sheets and modals over either leave the screen beneath them in charge.
 *
 * Search is a drill-in too, wherever it is opened from: a way to find a task rather than a
 * place to be, it opens over the screen the person was on, and its Cancel, like Back, returns
 * them there (`screens/task-search.tsx`).
 *
 * Whether a screen is a root, and which place Home shows, is read from the stack's state alone,
 * never from how it got there, so the Menu, the swipe, the transition, the dock and the
 * sidebar's mark cannot disagree.
 */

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
  "Thread",
]);

/** Each pair shares one dock. Only the new task and its grid are places inside Home. */
export type DockPlace = HomePlace | "Thread" | "ThreadTabs";

export function dockPlace(state: StackView): DockPlace | null {
  if (state.routes[0]?.name !== "Home") return null;
  const route = layoutRoute(state);
  if (route?.name === "Home") return homePlace(route);
  if (route?.name === "Thread" || route?.name === "ThreadTabs") return route.name;
  return null;
}

/** Switch from the current screen only. A stale press cannot pop a sheet or open a second grid. */
export function switchDock(state: StackView, to: DockPlace): NavigationAction | null {
  const route = state.routes[state.index];
  if (!route || !isRecord(route.params) || presentedFrom(state) >= 0) return null;
  const { deploymentId, threadId } = route.params;
  if (typeof deploymentId !== "string") return null;
  if (route.name === "Thread" && to === "ThreadTabs" && typeof threadId === "string")
    return StackActions.push("ThreadTabs", { deploymentId, originThreadId: threadId });
  if (
    route.name === "ThreadTabs" &&
    to === "Thread" &&
    state.routes[state.index - 1]?.name === "Thread"
  )
    return StackActions.pop(1);
  if (route.name !== "Home" || (to !== "NewTask" && to !== "Tabs")) return null;
  const page = to === "Tabs" ? sideMemory.page : null;
  return openTopLevel(state, page ?? placeTarget(to, deploymentId));
}

/** The target that brings Home forward with `place` in front. */
export function placeTarget(place: HomePlace, deploymentId: string): TopLevelTarget {
  return { name: place === "Tabs" ? "Tabs" : "Home", params: { deploymentId } };
}

/**
 * Where the root in front is: Home, or the root over it; null outside a Deployment's stack.
 * Tabs is a root of its own, if one Home holds: what stands over it, a task opened from a card
 * included, is drilled into from it. The other roots stand over Home's new task.
 */
export function topLevelIndex(state: StackView): 0 | 1 | 2 | null {
  const home = state.routes[0];
  if (home?.name !== "Home") return null;
  const above = state.routes[1];
  if (
    above === undefined ||
    presentedFrom(state) === 1 ||
    homePlace(home) !== "NewTask" ||
    !rootNames.has(above.name)
  )
    return 0;
  // A root task's grid shares its Menu and drawer gesture. A nested task keeps native Back.
  return above.name === "Thread" && state.routes[2]?.name === "ThreadTabs" ? 2 : 1;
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

/** Conversations a tab is opened from: a task, a subagent of one, a connected agent. */
const conversations: ReadonlySet<string> = new Set(["AgentView", "Subagent", "Thread"]);

/**
 * Where a tab's way out goes, by where browsing began (`browserOrigin`): back to the conversation
 * the tab was opened from; to a new task, from Home and its Tabs; and, as Done, back to anything
 * else that opened it, such as Settings or a sign-in, which goes on from there.
 */
export type BrowserExit = "conversation" | "done" | "new-task";

export function browserExit(state: StackView, key: string): BrowserExit {
  const { route } = browserOrigin(state, key);
  if (route === undefined || route.name === "Home") return "new-task";
  return conversations.has(route.name) ? "conversation" : "done";
}

/** The one step out of the browser from the tab's screen `key`. The tab stays open. */
export function leaveBrowser(
  state: StackView,
  key: string,
  deploymentId: string,
): NavigationAction | null {
  return browserExit(state, key) === "new-task"
    ? openTopLevel(state, placeTarget("NewTask", deploymentId))
    : StackActions.pop(browserOrigin(state, key).depth);
}

/**
 * Opens Search over the screen in front, from Home's bar or the sidebar: a drill-in, so its
 * Cancel and Back return to that screen. React Navigation's navigate pushes it, unless Search is
 * already in front, which then stays as it is rather than opening a second one over itself.
 */
export function openSearch(deploymentId: string): NavigationAction {
  return { type: "NAVIGATE", payload: { name: "TaskSearch", params: { deploymentId } } };
}
