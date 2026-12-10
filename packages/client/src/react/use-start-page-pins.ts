import { useCallback, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import { canPin } from "../host/start-page-library.js";

/**
 * The New tab items the person pinned, in order, and the one way to pin or
 * unpin one. Pins are kept on this device for this person (`BrowserPreferences`).
 */
export function useStartPagePins(hostClient: HostClient): {
  readonly pinned: readonly string[];
  /** Whether Pin is offered for `key`: false once the pins are full (`startPagePinLimitReason`). */
  readonly canPin: (key: string) => boolean;
  readonly toggle: (key: string) => void;
  /** Unpins what the library found gone (`StartPageLibrary.gone`). */
  readonly forget: (keys: readonly string[]) => void;
} {
  const preferences = hostClient.browserPreferences;
  const get = useCallback(() => preferences.pinnedItems, [preferences]);
  const pinned = useSyncExternalStore(preferences.subscribe, get, get);
  const toggle = useCallback((key: string) => preferences.togglePinnedItem(key), [preferences]);
  const forget = useCallback(
    (keys: readonly string[]) => preferences.forgetPinnedItems(keys),
    [preferences],
  );
  const pinnable = useCallback((key: string) => canPin(pinned, key), [pinned]);
  return { pinned, canPin: pinnable, toggle, forget };
}
