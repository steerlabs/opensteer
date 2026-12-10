/**
 * Settings › Devices. Its detail pages live under it: `/settings/devices/:deviceId`,
 * `/settings/devices/:deviceId/tools/:connectionId`, `/settings/devices/other/:pluginId`.
 */
export const devicesRoute = "/settings/devices";

export function computerAppAnchorId(definitionId: string): string {
  return `computer-app-${definitionId}`;
}

export function deviceRoute(machineId: string): string {
  return `${devicesRoute}/${encodeURIComponent(machineId)}`;
}

export function deviceDataToolsRoute(deviceId: string, connectionId: string): string {
  return `${deviceRoute(deviceId)}/tools/${encodeURIComponent(connectionId)}`;
}

/** A device reached through a local server, by the plugin record that registered it. */
export function otherDeviceRoute(pluginId: string): string {
  return `${devicesRoute}/other/${encodeURIComponent(pluginId)}`;
}

/**
 * The one route to one app on one device. The Apps settings link here by
 * device and definition rather than carrying a second copy of its editor.
 */
export function deviceAppRoute(input: {
  readonly definitionId: string;
  readonly runnerId: string;
}): string {
  return `${deviceRoute(input.runnerId)}#${computerAppAnchorId(input.definitionId)}`;
}

export function computerAppIdFromHash(hash: string): string | null {
  const bare = hash.startsWith("#") ? hash.slice(1) : hash;
  const prefix = computerAppAnchorId("");
  return bare.startsWith(prefix) && bare.length > prefix.length ? bare.slice(prefix.length) : null;
}
