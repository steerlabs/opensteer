import { useCallback, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import { pluginDataVersion } from "../host/plugin-data.js";

const noSubscription = () => () => undefined;

/**
 * The plugin's data revision (`pluginDataVersion`): put it in a read's dependencies and the read
 * runs again when the plugin says its data changed, or after a reconnect.
 */
export function usePluginDataVersion(client: HostClient | null, pluginId: string): number {
  const read = useCallback(
    () => pluginDataVersion(client?.getSnapshot(), pluginId),
    [client, pluginId],
  );
  return useSyncExternalStore(client?.subscribe ?? noSubscription, read);
}
