import { useSyncExternalStore } from "react";
import { presentedFrom } from "./navigation-presentations.js";
import {
  StackActions,
  createNavigationContainerRef,
  type InitialState,
} from "@react-navigation/native";
import type { RootParamList } from "./navigation.js";
import type { PendingDestination } from "./pending-destination.js";
import { sideMemory } from "./side-memory.js";
import type { TopLevelTarget } from "./top-level.js";
import { deploymentRoot, deploymentsRoot, selectionRootTransition } from "./navigation-state.js";

/**
 * The one handle the app root has on navigation. A deep link and a
 * notification arrive outside React's tree, so the only correct way to answer
 * them is a reference to the container that is already mounted.
 */
export const navigationRef = createNavigationContainerRef<RootParamList>();

const watchNavigation = (listener: () => void) => navigationRef.addListener("state", listener);
const sheetOver = (): boolean => {
  const state = navigationRef.isReady() ? navigationRef.getRootState() : undefined;
  return state !== undefined && presentedFrom(state) >= 0;
};

/** A root overlay must wait while the native stack owns the presenter. */
export function useStackCovered(): boolean {
  return useSyncExternalStore(watchNavigation, sheetOver, sheetOver);
}

/** Whether the root stack is already the bare Home screen for `deploymentId`. */
function isAtDeploymentRoot(deploymentId: string): boolean {
  if (!navigationRef.isReady()) return false;
  const state = navigationRef.getRootState();
  if (state === undefined || state.routes.length !== 1 || state.index !== 0) return false;
  const route = state.routes[0];
  return (
    route?.name === "Home" &&
    route.params !== undefined &&
    "deploymentId" in route.params &&
    route.params.deploymentId === deploymentId
  );
}

export function resetRoot(state: InitialState): void {
  if (navigationRef.isReady()) navigationRef.resetRoot(state);
}

// Opening a Home publishes the local selection before the Account exchange
// finishes. Only the Cloud Computer screen requesting another settings page may
// finish that handoff. A different route, selection or account moves on normally.
let cloudSettingsRequest: { key: string; deploymentId: string } | null = null;

export function holdForCloudSettings(deploymentId: string): () => void {
  const route = navigationRef.getCurrentRoute();
  if (route?.name !== "CloudComputer") return () => {};
  const request = { key: route.key, deploymentId };
  cloudSettingsRequest = request;
  return () => {
    if (cloudSettingsRequest === request) cloudSettingsRequest = null;
  };
}

export function openCloudSettings(
  deploymentId: string,
  page: "SettingsExternalAgents" | "SettingsAI",
): void {
  const base = navigationRef.getRootState()?.routes[0];
  if (
    base?.name === "Home" &&
    base.params &&
    "deploymentId" in base.params &&
    base.params.deploymentId === deploymentId
  ) {
    if (page === "SettingsAI") navigationRef.navigate("SettingsAI", { deploymentId });
    else navigationRef.navigate("SettingsExternalAgents", { deploymentId });
    return;
  }
  // Nothing from the previous Home may remain behind the new screen.
  resetRoot({
    index: 1,
    routes: [
      { name: "Home", params: { deploymentId } },
      { name: page, params: { deploymentId } },
    ],
  });
}

/** Moves the root stack when the client's published selection changes, outside deferred modals. */
export function reconcileRootSelection(input: {
  readonly destinations: Pick<PendingDestination, "reconciled" | "selectionToReconcile">;
  readonly selection: { readonly deploymentId: string | null; readonly status: string };
}): void {
  const { destinations, selection } = input;
  if (
    selection.status !== "ready" ||
    !navigationRef.isReady() ||
    !destinations.selectionToReconcile(selection.deploymentId)
  )
    return;
  const state = navigationRef.getRootState();
  if (state === undefined) return;
  if (
    cloudSettingsRequest &&
    cloudSettingsRequest.key === state.routes[state.index]?.key &&
    cloudSettingsRequest.deploymentId === selection.deploymentId
  )
    return;
  const base = state.routes[0];
  const baseId = base?.params && "deploymentId" in base.params ? base.params.deploymentId : null;
  const transition = selectionRootTransition({
    activeRouteName: state.routes[state.index]?.name ?? null,
    baseDeploymentId: typeof baseId === "string" ? baseId : null,
    baseRouteName: base?.name ?? null,
    deploymentId: selection.deploymentId,
  });
  if (transition === "defer") return;
  destinations.reconciled(selection.deploymentId);
  if (transition !== null) resetRoot(transition);
}

export function resetToDeployments(): void {
  resetRoot(deploymentsRoot());
}

/** Arrives at the bare Home root for `deploymentId`; does nothing if already there. */
export function resetToDeployment(deploymentId: string): void {
  if (!isAtDeploymentRoot(deploymentId)) resetRoot(deploymentRoot(deploymentId));
}

/** Opens a subagent's own view over whatever is in front, from outside a screen's tree. */
export function pushSubagent(params: RootParamList["Subagent"]): void {
  if (navigationRef.isReady()) navigationRef.dispatch(StackActions.push("Subagent", params));
}

/** Links, notifications and Voice share the root entry. */
export function enterSide(target: TopLevelTarget): boolean {
  if (!navigationRef.isReady()) return false;
  let state = navigationRef.getRootState();
  if (state === undefined) return false;
  const deploymentId = "deploymentId" in target.params ? target.params.deploymentId : undefined;
  const home = state.routes[0];
  const currentDeployment =
    home?.params && "deploymentId" in home.params ? home.params.deploymentId : null;
  if (typeof deploymentId === "string" && currentDeployment !== deploymentId) {
    state = {
      ...state,
      index: 0,
      routes: [{ key: `Home:${deploymentId}`, name: "Home", params: { deploymentId } }],
    };
  }
  if (state.routes[0]?.name !== "Home") {
    navigationRef.dispatch(StackActions.push(target.name, target.params));
    return true;
  }
  const action = sideMemory.enter(state, target);
  if (action === null) return false;
  navigationRef.dispatch(action);
  return true;
}
