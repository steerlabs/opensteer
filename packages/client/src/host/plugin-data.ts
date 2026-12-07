import type { HostClient, HostSnapshot } from "./client.js";

/**
 * Which revision of a plugin's data a view last read: it moves on each `host.plugins-changed`
 * naming the plugin in `dataPluginIds`, and on every reconnect, since notices are not replayed.
 * A notice carries nothing; a view that shows the plugin's data reads it again (`plugins.call`).
 */
export function pluginDataVersion(snapshot: HostSnapshot | null | undefined, pluginId: string) {
  return (snapshot?.pluginDataVersions?.[pluginId] ?? 0) + (snapshot?.pluginsResyncRevision ?? 0);
}

/** Calls `listener` each time the plugin's data should be read again. Returns its release. */
export function onPluginData(
  client: Pick<HostClient, "getSnapshot" | "subscribe">,
  pluginId: string,
  listener: () => void,
): () => void {
  let seen = pluginDataVersion(client.getSnapshot(), pluginId);
  return client.subscribe(() => {
    const version = pluginDataVersion(client.getSnapshot(), pluginId);
    if (version === seen) return;
    seen = version;
    listener();
  });
}
