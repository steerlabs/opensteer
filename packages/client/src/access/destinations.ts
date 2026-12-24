import type { DeviceFeature } from "@opensteer/core";
import { accessTargetKey, type AccessTarget, type AccessView } from "@opensteer/protocol";
import { accessCopy } from "./copy.js";

export function accessDestination(target: AccessTarget) {
  switch (target.kind) {
    case "device":
      return { page: "device", deviceId: target.deviceId } as const;
    case "files":
      return { page: "files", deviceId: target.deviceId } as const;
    case "apps":
    case "app":
      return {
        page: "apps",
        deviceId: target.deviceId,
        focus: target.kind === "app" ? accessTargetKey(target) : null,
      } as const;
    case "plugin":
      return { page: "plugin", pluginId: target.pluginId, source: target.source } as const;
    default:
      return { page: "device", deviceId: target.deviceId, focus: target.kind } as const;
  }
}
export type AccessDestination =
  | Exclude<ReturnType<typeof accessDestination>, { page: "device" }>
  /** A device's page; `focus` is what a phone has of its own there, such as its Photos. */
  | { page: "device"; deviceId: string; focus?: DeviceFeature }
  /** The installed plugins on one computer. */
  | { page: "plugins"; deviceId: string }
  | { page: "agents" };

/** To the page where a device's own access is chosen. */
export function openDevice({
  deviceId,
  name,
}: {
  readonly deviceId: string;
  readonly name: string;
}) {
  return {
    label: accessCopy.open(name),
    destination: { page: "device", deviceId } satisfies AccessDestination,
  };
}

/** What a change is judged against: the plugin it is of, or the device it is on. */
export function accessRevision(view: AccessView, target: AccessTarget) {
  return target.kind === "plugin"
    ? view.plugins.find((plugin) => plugin.pluginId === target.pluginId)?.revision
    : view.devices.find((device) => device.deviceId === target.deviceId)?.revision;
}
