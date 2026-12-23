import type { TabId } from "@opensteer/core";
import { StackActions } from "@react-navigation/native";
import { navigationRef } from "../navigation-ref.js";
import { tabRoute } from "../browser/surface-route.js";

/** What a Run's show or the voice call brings into view: a task, or exactly one tab. */
export type ShowTarget =
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "tab"; readonly tabId: TabId };

/** The route naming the conversation here: the one on screen, or beneath the places over it. */
export function conversationRoute() {
  const route = navigationRef.getCurrentRoute();
  if (route?.name !== "WorkspaceBrowser") return route;
  return navigationRef.getRootState()?.routes.findLast(({ name }) => name !== "WorkspaceBrowser");
}

export function show(deploymentId: string | null, target: ShowTarget): boolean {
  if (!deploymentId || !navigationRef.isReady()) return false;
  const route = navigationRef.getCurrentRoute();
  // Showing a tab closes the search over it, which would lose what the person is typing.
  if (route?.name === "BrowserSearch") return false;
  const current = route?.params as Record<string, unknown> | undefined;
  const name = target.kind === "thread" ? "Thread" : "WorkspaceBrowser";
  const params =
    target.kind === "thread"
      ? { deploymentId, threadId: target.threadId }
      : tabRoute(deploymentId, target.tabId);
  if (
    route?.name === name &&
    current &&
    Object.entries(params).every(([key, value]) => current[key] === value)
  )
    return false;
  // The shown screen goes over the task, so Back returns to it; a tab takes another's place
  // (`oneBrowser`).
  navigationRef.dispatch(StackActions.push(name, params));
  return true;
}
