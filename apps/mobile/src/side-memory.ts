import { CommonActions, StackActions, type NavigationAction } from "@react-navigation/native";
import { isRecord } from "@opensteer/shared/isRecord";
import { presentedFrom } from "./navigation-presentations.js";
import {
  homePlace,
  showing,
  type HomePlace,
  type StackView,
  type TopLevelTarget,
} from "./navigation-places.js";

type SideRoute = {
  readonly name: string;
  readonly key?: string;
  readonly params?: object | undefined;
};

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
  #page: TopLevelTarget | null = null;
  /** The new task has been asked for and Home has not shown it yet. */
  #leavingPage = false;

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
    this.#page = null;
    this.#leavingPage = false;
  }

  /**
   * The page the person left for the new task, where the dock's Tabs side still is: like an
   * iPhone tab bar's item, it comes back as it was. Going to the grid, or closing the page, lets
   * it go.
   */
  get page(): TopLevelTarget | null {
    return this.#page;
  }

  closePage(closed: (page: SideRoute) => boolean): void {
    if (this.#page !== null && closed(this.#page)) this.#page = null;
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
    // On its way to the new task, Home can still say Tabs once more: that is not going to the grid.
    if (homePlace(home) === "NewTask") this.#leavingPage = false;
    else if (end === 1 && !this.#leavingPage) this.#page = null;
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
    const front = routes.at(-1);
    this.#leavingPage =
      chain.length === 0 && place === "NewTask" && front?.name === "WorkspaceBrowser";
    if (this.#leavingPage && front !== undefined) this.#page = pageAlone(front);
    if (chain.length === 0) {
      // Home stays mounted, and keeps what its new task is for: the group chosen, or the manager
      // being set up, whose own draft any other way to a new task leaves for next time.
      const { manager, ...held } = isRecord(home.params) ? home.params : {};
      const asked: Readonly<Record<string, unknown>> = isRecord(target.params) ? target.params : {};
      if (
        target.name === "Home" &&
        (("groupId" in asked && asked["groupId"] !== held["groupId"]) ||
          (asked["manager"] === true) !== (manager === true))
      ) {
        this.#chain = [];
        return this.#reset(state, [], place, { ...held, ...asked });
      }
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
    params?: object,
  ): NavigationAction | null {
    const home = state.routes[0];
    if (home?.name !== "Home") return null;
    const shown = place === undefined || place === homePlace(home) ? home : showing(home, place);
    const action = CommonActions.reset({
      index: chain.length,
      routes: [params ? { ...shown, params } : shown, ...chain],
    });
    return { type: action.type, payload: action.payload ?? {} };
  }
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

/** The page by itself, fading in as the dock's sides do: nothing of where it was first opened. */
function pageAlone(route: SideRoute): TopLevelTarget | null {
  const params = isRecord(route.params) ? route.params : {};
  const { deploymentId, tabId } = params;
  return typeof deploymentId === "string" && typeof tabId === "string"
    ? { name: route.name, params: { arrival: "new-tab", deploymentId, tabId } }
    : null;
}

export const sideMemory = new SideMemory();
