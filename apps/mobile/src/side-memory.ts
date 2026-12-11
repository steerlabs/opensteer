import { CommonActions, StackActions, type NavigationAction } from "@react-navigation/native";
import { isRecord } from "@opensteer/shared/isRecord";
import { presentedFrom } from "./navigation-presentations.js";
import {
  homePlace,
  homePlaces,
  type HomePlace,
  type StackView,
  type TopLevelTarget,
} from "./top-level.js";

type SideRoute = {
  readonly name: string;
  readonly key?: string;
  readonly params?: object | undefined;
};

/** The Home route as the stack holds it, with its places' own state once they have one. */
type HomeRoute = StackView["routes"][number];

const landingParams = new Set([
  "messageId",
  "requestId",
  "replyId",
  "pendingBrowserTab",
  "arrival",
]);

function remember(route: SideRoute): SideRoute {
  const params = isRecord(route.params)
    ? Object.fromEntries(Object.entries(route.params).filter(([key]) => !landingParams.has(key)))
    : undefined;
  return {
    name: route.name,
    ...(route.key === undefined ? {} : { key: route.key }),
    ...(params === undefined ? {} : { params }),
  };
}

/** One account/Deployment's warm navigation address above Home, never persisted. */
export class SideMemory {
  #account: string | null | undefined;
  #deployment: string | null = null;
  #chain: readonly SideRoute[] = [];

  account(subject: string | null): boolean {
    if (this.#account === subject) return false;
    const changed = this.#account !== undefined;
    this.#account = subject;
    this.clear();
    return changed;
  }

  clear(): void {
    this.#chain = [];
    this.#deployment = null;
  }

  record(state: StackView): void {
    const home = state.routes[0];
    if (home?.name !== "Home") {
      this.clear();
      return;
    }
    const deployment = isRecord(home.params) ? home.params["deploymentId"] : undefined;
    if (typeof deployment !== "string") return;
    if (this.#deployment !== deployment) {
      this.clear();
      this.#deployment = deployment;
    }
    const presented = presentedFrom(state);
    const end = presented < 0 ? state.index + 1 : presented;
    this.#chain = state.routes.slice(1, end).map(remember);
  }

  /**
   * An explicit entry replaces the remembered address. The new task and Tabs are Home itself,
   * with that place in front; anything else lands over the new task, and a tab opened from
   * outside the grid over Tabs, so Back from it finds the rest.
   */
  enter(state: StackView, target: TopLevelTarget): NavigationAction | null {
    this.record(state);
    const home = state.routes[0];
    if (home?.name !== "Home") return null;
    if (presentedFrom({ index: 0, routes: [target] }) === 0)
      return this.#reset(state, [...this.#chain, target]);
    const presented = presentedFrom(state);
    const routes = state.routes.slice(1, presented < 0 ? state.index + 1 : presented);
    const { chain, place } = arrival(target);
    const samePlace = place === homePlace(home);
    if (chain.length === 0) {
      if (samePlace && state.index === 0) return null;
      this.#chain = [];
      return samePlace ? StackActions.popToTop() : this.#reset(state, [], place);
    }
    const current = routes[chain.length - 1];
    const params = isRecord(current?.params) ? current.params : {};
    if (
      samePlace &&
      current?.name === target.name &&
      chain.every((route, index) => routes[index]?.name === route.name) &&
      Object.entries(target.params).every(
        ([key, value]) => !landingParams.has(key) && params[key] === value,
      )
    )
      return state.index === chain.length ? null : StackActions.pop(state.index - chain.length);
    this.#chain = chain.map(remember);
    return this.#reset(state, chain, place);
  }

  /** Only confirmed removal trims history; list absence is not invalidity. */
  trim(state: StackView, invalid: (route: SideRoute) => boolean): NavigationAction | null {
    this.record(state);
    const index = this.#chain.findIndex(invalid);
    if (index < 0) return null;
    this.#chain = this.#chain.slice(0, index);
    return this.#reset(state, this.#chain);
  }

  /** Home under `chain`, with `place` in front when it names one Home is not already showing. */
  #reset(
    state: StackView,
    chain: readonly SideRoute[],
    place?: HomePlace,
  ): NavigationAction | null {
    const home = state.routes[0];
    if (home?.name !== "Home") return null;
    const shown = place === undefined || place === homePlace(home) ? home : showing(home, place);
    const action = CommonActions.reset({ index: chain.length, routes: [shown, ...chain] });
    return { type: action.type, payload: action.payload ?? {} };
  }
}

/**
 * Home with `place` in front. Its places keep their routes, and so their screens, the draft and
 * where the grid was: the state is handed back partial, for Home's navigator to settle as it
 * would any reset, its routes' keys kept. A Home whose navigator has no state yet names its
 * places, which mount as it first renders them.
 */
function showing(home: HomeRoute, place: HomePlace): HomeRoute {
  const routes = home.state?.routes ?? homePlaces.map((name) => ({ name }));
  const index = Math.max(
    0,
    routes.findIndex((route) => route.name === place),
  );
  return { ...home, state: { index, routes, stale: true } };
}

/**
 * Where an entry lands: the place Home shows, and the routes over it. The new task and Tabs are
 * Home's own places; a tab alone stands over the grid it belongs to; anything else stands over
 * the new task, as every root but Tabs does (`topLevelIndex`).
 */
function arrival(target: TopLevelTarget): {
  readonly chain: readonly SideRoute[];
  readonly place: HomePlace;
} {
  if (target.name === "Home") return { chain: [], place: "NewTask" };
  if (target.name === "Tabs") return { chain: [], place: "Tabs" };
  const deploymentId = isRecord(target.params) ? target.params["deploymentId"] : undefined;
  if (target.name === "WorkspaceBrowser" && typeof deploymentId === "string")
    return { chain: [target], place: "Tabs" };
  return { chain: [target], place: "NewTask" };
}

export const sideMemory = new SideMemory();
