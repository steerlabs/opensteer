import { useCallback, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import { togglePinnedItem } from "../host/start-page-library.js";

/**
 * The New tab items the person pinned, in order, and the one way to pin or
 * unpin one. Pins are kept on this device for this person (`BrowserPreferences`).
 */
export function useStartPagePins(hostClient: HostClient): {
  readonly pinned: readonly string[];
  readonly toggle: (key: string) => void;
} {
  const preferences = hostClient.browserPreferences;
  const get = useCallback(() => preferences.pinnedItems, [preferences]);
  const pinned = useSyncExternalStore(preferences.subscribe, get, get);
  const toggle = useCallback(
    (key: string) => {
      preferences.pinnedItems = togglePinnedItem(preferences.pinnedItems, key);
    },
    [preferences],
  );
  return { pinned, toggle };
}
