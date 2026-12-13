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

/** Home's two places, in the order its navigator keeps them: the first is where Home opens. */
const homePlaces = ["NewTask", "Tabs"] as const;

export type HomePlace = (typeof homePlaces)[number];

/** The place a Home route in the stack's state shows: its navigator's route in front. */
export function homePlace(route: StackRoute): HomePlace {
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
  const routes = home.state?.routes ?? homePlaces.map((name) => ({ name }));
  const index = Math.max(
    0,
    routes.findIndex((route) => route.name === place),
  );
  return { ...home, state: { index, routes, stale: true } };
}

/** The global grid and a task's grid share page navigation and a sidebar entry. */
export function isTabsGrid(route: StackRoute | undefined): boolean {
  return route?.name === "ThreadTabs" || (route?.name === "Home" && homePlace(route) === "Tabs");
}
