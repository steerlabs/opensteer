import type { HostSnapshot } from "@opensteer/client/host";
import { isRecord } from "@opensteer/shared/isRecord";
import { paramsTabId } from "./browser/surface-route.js";

/**
 * List absence, initial bootstrap and failed reads never establish deletion. A closed tab is its
 * own screen's to answer (`TabSurface`), so it never takes away what stands over that screen.
 */
export function personalRouteInvalid(
  route: { readonly name: string; readonly params?: object | undefined },
  snapshot: HostSnapshot,
): boolean {
  const params = isRecord(route.params) ? route.params : {};
  return (
    route.name === "Thread" &&
    params["deploymentId"] === snapshot.deploymentId &&
    typeof params["threadId"] === "string" &&
    snapshot.threadLookups[params["threadId"]] === "missing"
  );
}

/** Whether a page's tab is closed: gone from the list, once the list is whole. */
export function pageClosed(
  route: { readonly params?: object | undefined },
  tabs: HostSnapshot["tabs"],
): boolean {
  const tabId = paramsTabId(route.params);
  return tabId !== null && !tabs.syncing && tabs.get(tabId) === undefined;
}
