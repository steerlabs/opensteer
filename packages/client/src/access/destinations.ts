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

/** What a change is judged against: the device it is on for a built-in, or the installed plugin
 * itself (including its per-computer installations). */
export function accessRevision(view: AccessView, target: AccessTarget) {
  if (target.kind === "plugin") {
    const plugin = view.plugins.find((p) => p.pluginId === target.pluginId);
    if (plugin && !plugin.fromDevice) return plugin.revision;
    const source = target.source;
    if (source.kind === "device")
      return view.devices.find((d) => d.deviceId === source.deviceId)?.revision;
    return plugin?.revision;
  }
  return view.devices.find((d) => d.deviceId === target.deviceId)?.revision;
}
