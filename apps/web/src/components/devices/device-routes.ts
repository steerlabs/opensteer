/** Settings › Devices. Each device's page is under it: `/settings/devices/:deviceId`. */
export const devicesRoute = "/settings/devices";

export function deviceRoute(machineId: string): string {
  return `${devicesRoute}/${encodeURIComponent(machineId)}`;
}
