import type { TabRoute } from "./browser/surface-route.js";
import { isSheet } from "./navigation-presentations.js";

export interface StackRoute {
  readonly key: string;
  readonly name: string;
  readonly params?: object | undefined;
  /** A route's own navigator's state, as Home's places are kept; absent until it has one. */
  readonly state?: NestedState | undefined;
}

/** As much of a nested navigator's state as this reads; partial while a reset settles. */
interface NestedState {
  readonly index?: number | undefined;
  readonly routes: readonly { readonly name: string }[];
  readonly stale?: boolean | undefined;
}

/** As much of the stack's state as this reads. */
export interface StackView {
  readonly index: number;
  readonly routes: readonly StackRoute[];
}

/**
 * A screen the sidebar, the dock, a link or Home's Send opens over the mounted Home. `Home` is
 * Home with its new task in front, `Tabs` Home with Tabs in front.
 */
export interface TopLevelTarget {
  readonly name: string;
  readonly params: object;
}

/** Home's two places, in the order its navigator keeps them. */
const homePlaces = ["NewTask", "Tabs"] as const;

export type HomePlace = (typeof homePlaces)[number];

/** The place a Home route in the stack's state shows: its navigator's route in front. */
export function homePlace(route: {
  readonly name: string;
  readonly state?: NestedState | undefined;
}): HomePlace {
  const places = route.state;
  return places?.routes[places.index ?? 0]?.name === "Tabs" ? "Tabs" : "NewTask";
}

/**
 * Home with `place` in front. Its places keep their routes, and so their screens, the draft and
 * where the grid was: the state is handed back partial, for Home's navigator to settle as it
 * would any reset, its routes' keys kept. A Home whose navigator has no state yet names its
 * places, which mount as it first renders them.
 */
export function showing(home: StackRoute, place: HomePlace): StackRoute {
  return { ...home, state: homePlaceState(place, home.state?.routes) };
}

/** A cold launch and a dock switch use the same partial state for the tab router. */
export function homePlaceState(
  place: HomePlace,
  routes: NestedState["routes"] = homePlaces.map((name) => ({ name })),
) {
  const index = Math.max(
    0,
    routes.findIndex((route) => route.name === place),
  );
  return { index, routes: [...routes], stale: true as const };
}

/** The global grid and a task's grid share page navigation and a sidebar entry. */
export function isTabsGrid(route: StackRoute | undefined): boolean {
  return route?.name === "ThreadTabs" || (route?.name === "Home" && homePlace(route) === "Tabs");
}

/**
 * The stack with one browser screen in front, however a tab was opened: a tab opened over
 * another, or from a sheet or search over it, takes that tab's place in the screen that showed it.
 * Where browsing was opened from stays beneath, so leaving it is always one step. The router
 * holds every navigation to this (`navigation.tsx`).
 */
export function oneBrowser<State extends StackView>(state: State): State {
  const front = state.routes[state.index];
  if (front?.name !== "WorkspaceBrowser") return state;
  let index = state.index - 1;
  while (isSheet(state.routes[index]?.name ?? "")) index--;
  const under = state.routes[index];
  if (under?.name !== "WorkspaceBrowser") return state;
  const { threadId, selectedFromTabs } = under.params as TabRoute;
  const params = { selectedFromTabs, ...front.params, arrival: undefined, threadId };
  return { ...state, index, routes: [...state.routes.slice(0, index), { ...under, params }] };
}

/** Screens a tab is reached through, and reached again by Back: browsing began beneath them. */
const browsing: ReadonlySet<string> = new Set(["Apps", "ThreadTabs", "WorkspaceBrowser"]);

/** The screen browsing began from, for the tab's screen `key`, and how far beneath it that is. */
export function browserOrigin(state: StackView, key: string) {
  const tab = state.routes.findIndex((route) => route.key === key);
  let index = tab - 1;
  while (browsing.has(state.routes[index]?.name ?? "")) index--;
  return { depth: tab - index, route: state.routes[index] };
}
