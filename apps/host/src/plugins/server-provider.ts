import { hiddenTarget, refused, type DeviceId } from "@opensteer/core";
import {
  commandNotFoundMessage,
  type PluginInventoryItem,
  type PluginServerStore,
} from "@opensteer/database";

export function serverInstallation(
  rows: Awaited<ReturnType<PluginServerStore["installations"]>>,
  deviceId?: DeviceId,
) {
  if (!deviceId && rows.length > 1)
    throw refused("bad_request", "Choose a device for this plugin server.");
  const row = deviceId ? rows.find((row) => row.deviceId === deviceId) : rows[0];
  if (!row) throw hiddenTarget(commandNotFoundMessage, "not_found");
  return row;
}

/** A sole server always keeps the plugin's original tool names, even after a move. */
export function serverProvider(
  plugin: Pick<PluginInventoryItem, "id" | "transportId" | "installations">,
  installationId = plugin.id,
) {
  const primary = installationId === plugin.id || plugin.installations.length === 1;
  return `app_server_${primary ? (plugin.transportId ?? plugin.id) : installationId}`;
}
