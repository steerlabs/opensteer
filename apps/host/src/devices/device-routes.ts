import { macAppIdentityOf } from "@opensteer/integration-core/computer-app";
import { hostApi, rpcSuccess, type HostApiHandlers } from "@opensteer/protocol";
import type { ComputerViewService } from "../computer-use/computer-view-service.js";
import { requireSession } from "../server/rpc-context.js";
import type { PluginSettingsStore } from "@opensteer/database";
import type { DeviceService } from "./device-service.js";

export interface DeviceRpcOptions {
  readonly devices: Pick<DeviceService, "appResolver" | "selfDeviceId">;
  readonly computerViews?: Pick<ComputerViewService, "approved"> | undefined;
  readonly settings: Pick<PluginSettingsStore, "skills">;
}

/** The skills in the agent home folder, and what a person picks an app from. */
export function createDeviceRpcHandlers({
  devices,
  computerViews,
  settings,
}: DeviceRpcOptions): Pick<
  HostApiHandlers,
  "computer.apps.approved" | "computer.apps.installed" | "skills.list"
> {
  return {
    "skills.list": async (_input, context) =>
      rpcSuccess({ skills: await settings.skills(requireSession(context).user.id) }),
    "computer.apps.approved": async (_input, context) => {
      const owner = requireSession(context).user.id;
      return rpcSuccess({ apps: computerViews ? await computerViews.approved(owner) : [] });
    },
    "computer.apps.installed": async ({ runnerId, ...input }, context) => {
      const installed = await devices.appResolver.installedComputerApps({
        ...input,
        deviceId: await devices.selfDeviceId(runnerId),
        actorUserId: requireSession(context).user.id,
      });
      // Mac apps stay in `apps`; a Windows or Linux computer's apps travel in `desktopApps`.
      const apps = installed.apps.flatMap((app) => {
        const mac = macAppIdentityOf(app.identity);
        return mac ? [{ ...app, identity: mac }] : [];
      });
      const desktopApps = installed.apps.filter((app) => !macAppIdentityOf(app.identity));
      return rpcSuccess(
        hostApi["computer.apps.installed"].success.parse({
          ...installed,
          apps,
          ...(desktopApps.length ? { desktopApps } : {}),
        }),
      );
    },
  };
}
