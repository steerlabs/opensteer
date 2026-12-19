import { useCallback, useSyncExternalStore } from "react";
import type { TabId } from "@opensteer/core";
import type { HostClient } from "../host/client.js";
import { hostSnapshotStore } from "../host/host-snapshot-store.js";
import { workspaceBrowsers } from "../host/browser-controller.js";

/** Reading the chrome never opens a tab or retains a viewer. */
export function useBrowserController(
  client: HostClient,
  sessionId: string | undefined,
  tabId: string | undefined,
) {
  // A provisional row can acquire its placement while its surface is still
  // absent. Observe that change independently of the viewer snapshot.
  const select = useCallback(() => workspaceBrowsers(client).forTab(tabId), [client, tabId]);
  const controller = useSyncExternalStore(hostSnapshotStore(client).subscribe, select, select);
  const get = useCallback(
    () =>
      sessionId === undefined || tabId === undefined
        ? undefined
        : controller.getSnapshot(sessionId, tabId),
    [controller, sessionId, tabId],
  );
  const surface = useSyncExternalStore(controller.subscribe, get, get);
  return { controller, surface };
}

export function useBrowserViewerSurface(
  client: HostClient,
  sessionId: string | undefined,
  surfaceId: string | undefined,
) {
  return useBrowserController(client, sessionId, surfaceId).surface;
}

/**
 * Whether this tab is awake. A Watch holds a sleeping tab's last picture and
 * never retains it, which would wake it; a tab the client does not list
 * counts as awake.
 */
export function useBrowserTabAwake(
  client: Pick<HostClient, "getSnapshot">,
  tabId: string | undefined,
): boolean {
  const tabs = client.getSnapshot().tabs;
  const subscribe = useCallback(
    (listener: () => void) =>
      tabId === undefined ? () => {} : tabs.subscribeTab(tabId as TabId, listener),
    [tabs, tabId],
  );
  const get = useCallback(
    () => tabId === undefined || tabs.get(tabId as TabId)?.state !== "asleep",
    [tabs, tabId],
  );
  return useSyncExternalStore(subscribe, get, get);
}
