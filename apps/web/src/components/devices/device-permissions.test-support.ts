import type { DevicePermissionsMap } from "@opensteer/core";
import type { DesktopDevicePermissions, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { act } from "react";
import { vi } from "vitest";

/** The desktop app on a computer whose system allows this much, until `say` tells its pages more. */
export function desktopWithPermissions(
  permissions: DevicePermissionsMap,
  about: Omit<DesktopDevicePermissions, "permissions"> = {},
) {
  const listeners = new Set<(state: DesktopDevicePermissions) => void>();
  let state: DesktopDevicePermissions = { ...about, permissions };
  const devicePermissions = vi.fn(async () => state);
  const turnOnPermissions = vi.fn<OpensteerDesktopBridge["turnOnPermissions"]>(
    async () => undefined,
  );
  return {
    bridge: {
      devicePermissions,
      onDevicePermissionsChanged: (listener: (next: DesktopDevicePermissions) => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      turnOnPermissions,
    },
    devicePermissions,
    listening: () => listeners.size,
    say: async (next: DevicePermissionsMap) => {
      state = { ...about, permissions: next };
      await act(async () => {
        for (const listener of listeners) listener(state);
      });
    },
    turnOnPermissions,
  };
}
