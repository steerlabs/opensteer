import type { HostSnapshot } from "@opensteer/client/host";
import { isRecord } from "@opensteer/shared/isRecord";
import { paramsTabId } from "./browser/surface-route.js";

/**
 * List absence, initial bootstrap and failed reads never establish deletion: a
 * tab route is gone only when the connected Host's complete list lacks its tab.
 */
export function personalRouteInvalid(
  route: { readonly name: string; readonly params?: object | undefined },
  snapshot: HostSnapshot,
): boolean {
  const params = isRecord(route.params) ? route.params : {};
  if (params["deploymentId"] !== snapshot.deploymentId) return false;
  if (route.name === "Thread" && typeof params["threadId"] === "string")
    return snapshot.threadLookups[params["threadId"]] === "missing";
  if (
    route.name !== "WorkspaceBrowser" ||
    snapshot.connection !== "connected" ||
    snapshot.session !== "authenticated" ||
    snapshot.can === null
  )
    return false;
  const tabId = paramsTabId(params);
  const tabs = snapshot.tabs;
  if (tabId === null || tabs.syncing || !tabs.complete) return false;
  // A popup that ended returns to the page that opened it (`TabSurface`).
  const openers = Array.isArray(params["popupOf"]) ? params["popupOf"] : [];
  return [tabId, ...openers].every((id) => tabs.get(id) === undefined);
}
