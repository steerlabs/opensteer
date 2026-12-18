import type { PluginInventoryItem } from "@opensteer/database";

/** A sole server always keeps the plugin's original tool names, even after a move. */
export function serverProvider(
  plugin: Pick<PluginInventoryItem, "id" | "transportId" | "installations">,
  installationId = plugin.id,
) {
  const primary = installationId === plugin.id || plugin.installations.length === 1;
  return `app_server_${primary ? (plugin.transportId ?? plugin.id) : installationId}`;
}
