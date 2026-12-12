import type { HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import { useCallback, useSyncExternalStore } from "react";

/**
 * The tab this phone showed last, for each Home it is signed in to: the one the grid rings and
 * opens at, as a phone's browser comes back to the page it was left on. It is this phone's own
 * and kept only while the app runs; a tab that has since closed is simply not in the grid to ring.
 */
interface LastTab {
  tabId: TabId | null;
  readonly listeners: Set<() => void>;
}

const lastTabs = new WeakMap<HostClient, LastTab>();

function lastTabOf(hostClient: HostClient): LastTab {
  let held = lastTabs.get(hostClient);
  if (held === undefined) {
    held = { listeners: new Set(), tabId: null };
    lastTabs.set(hostClient, held);
  }
  return held;
}

/** Says `tabId` is the tab in front on this phone now. */
export function rememberShownTab(hostClient: HostClient, tabId: TabId): void {
  const held = lastTabOf(hostClient);
  if (held.tabId === tabId) return;
  held.tabId = tabId;
  for (const listener of held.listeners) listener();
}

/** The tab this phone showed last, or null before it has shown one. */
export function lastShownTab(hostClient: HostClient): TabId | null {
  return lastTabOf(hostClient).tabId;
}

/** The same, for a screen that draws it: redrawn when another tab comes in front. */
export function useLastShownTab(hostClient: HostClient): TabId | null {
  const subscribe = useCallback(
    (listener: () => void) => {
      const { listeners } = lastTabOf(hostClient);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    [hostClient],
  );
  const read = useCallback(() => lastShownTab(hostClient), [hostClient]);
  return useSyncExternalStore(subscribe, read, read);
}
