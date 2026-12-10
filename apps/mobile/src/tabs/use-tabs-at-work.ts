import { actingOccupants, placeByKey, type HostClient } from "@opensteer/client/host";
import { useTabStrip, useTabsSyncing } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import { useCallback, useSyncExternalStore } from "react";

/** Open tabs an agent is acting in right now, read as each tab's acting dot reads it. */
export function useTabsAtWork(hostClient: HostClient, tabIds: readonly TabId[]): number {
  const subscribe = useCallback(
    (listener: () => void) => {
      const releases = [
        hostClient.getSnapshot().tabs.subscribe(listener),
        ...tabIds.map((tabId) => hostClient.subscribePlaceActivity(tabId, listener)),
      ];
      return () => {
        for (const release of releases) release();
      };
    },
    [hostClient, tabIds],
  );
  const read = useCallback(() => {
    const snapshot = hostClient.getSnapshot();
    return tabIds.filter((tabId) => {
      const place = placeByKey(snapshot, tabId);
      return (
        place !== undefined &&
        actingOccupants(place.occupants, hostClient.placeActivity(tabId)).some(
          (occupant) => occupant.acting,
        )
      );
    }).length;
  }, [hostClient, tabIds]);
  return useSyncExternalStore(subscribe, read, read);
}

/** What a glance at Tabs says: how many are open, and in how many an agent is acting. */
export interface TabsGlance {
  /** Null before the first list arrives, when no count is a claim worth making. */
  readonly open: number | null;
  readonly working: number;
}

/** Tabs at a glance, for any control that opens Tabs and says what is there. */
export function useTabsGlance(hostClient: HostClient): TabsGlance {
  const order = useTabStrip(hostClient).ordered;
  const syncing = useTabsSyncing(hostClient) && order.length === 0;
  const working = useTabsAtWork(hostClient, order);
  return { open: syncing ? null : order.length, working };
}

/** "Tabs, 3 open, 1 with agents working": the name of a control that opens Tabs. */
export function tabsGlanceLabel(glance: TabsGlance | null): string {
  if (glance === null) return "Tabs";
  return [
    glance.open === null ? "Tabs" : `Tabs, ${glance.open} open`,
    ...(glance.working === 0 ? [] : [`${glance.working} with agents working`]),
  ].join(", ");
}
