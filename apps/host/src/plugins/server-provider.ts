import { hiddenTarget, refused, type DeviceId } from "@opensteer/core";
import { commandNotFoundMessage, type PluginInventoryItem } from "@opensteer/database";

/** The one installation a request is about: the computer it names, or the only one there is. */
export function serverInstallation<
  Installation extends { readonly deviceId: DeviceId | null; readonly deviceName: string | null },
>(rows: readonly Installation[], deviceId?: DeviceId): Installation {
  if (!deviceId && rows.length > 1)
    throw refused(
      "bad_request",
      `This plugin is on several computers. Choose one (deviceId): ${rows
        .map((row) => `${row.deviceName ?? "A computer"} is ${row.deviceId}`)
        .join(", ")}.`.slice(0, 2_000),
    );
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
