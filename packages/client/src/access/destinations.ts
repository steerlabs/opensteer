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

/** What a change is judged against: the device it is on, or the installed plugin itself. A plugin
 * several devices carry has no revision of its own. */
export function accessRevision(view: AccessView, target: AccessTarget) {
  if (target.kind === "plugin") {
    const plugin = view.plugins.find((p) => p.pluginId === target.pluginId);
    if (!plugin?.fromDevice || target.source.kind !== "device") return plugin?.revision;
    const { deviceId } = target.source;
    return view.devices.find((d) => d.deviceId === deviceId)?.revision;
  }
  return view.devices.find((d) => d.deviceId === target.deviceId)?.revision;
}
