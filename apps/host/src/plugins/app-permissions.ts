import { DevicePermissionStateSchema, MacPluginPermissionSchema } from "@opensteer/core";
import type { PluginInventoryInstallation } from "@opensteer/database";
import type { PluginInstallationView } from "@opensteer/protocol";

/**
 * What macOS allows a plugin's own app on one Mac: each permission the version there asks for, as
 * the app last said it. Only the app can say, so one it never spoke of is off: it may never have
 * been downloaded there. Of a Mac that is away and never said, nobody knows it.
 */
export function appPermissions(
  { asks, permissions }: Pick<PluginInventoryInstallation, "asks" | "permissions">,
  online: boolean,
): PluginInstallationView["permissions"] {
  return asks.flatMap((name) => {
    const permission = MacPluginPermissionSchema.safeParse(name).data;
    const state = DevicePermissionStateSchema.safeParse(
      permissions?.[name] ?? (online ? "requestable" : "unknown"),
    ).data;
    return permission && state ? [{ permission, state }] : [];
  });
}
