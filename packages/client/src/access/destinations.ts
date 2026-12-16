import type { AccessTarget, AccessView } from "@opensteer/protocol";
import { accessTargetKey } from "@opensteer/protocol";

export function accessDestination(target: AccessTarget) {
  switch (target.kind) {
    case "device":
    case "files":
      return { page: target.kind, deviceId: target.deviceId } as const;
    case "apps":
    case "screen":
    case "app":
      return {
        page: "apps",
        deviceId: target.deviceId,
        focus: target.kind === "app" ? accessTargetKey(target) : null,
      } as const;
    case "plugin":
      return { page: "plugin", pluginId: target.pluginId, source: target.source } as const;
  }
}
export type AccessDestination =
  | ReturnType<typeof accessDestination>
  | { page: "plugins"; deviceId: string }
  | { page: "agent"; connectionId: string; pluginId?: string }
  | { page: "agents" };

export function accessRevision(view: AccessView, target: AccessTarget) {
  // Each device owns the revision for its built-in plugins, even when one
  // Calendar page groups sources from several computers and phones.
  if (target.kind === "plugin") {
    const { source, pluginId } = target;
    return source.kind === "device"
      ? view.devices.find((d) => d.deviceId === source.deviceId)?.revision
      : view.plugins.find((p) => p.pluginId === pluginId)?.revision;
  }
  return view.devices.find((d) => d.deviceId === target.deviceId)?.revision;
}
