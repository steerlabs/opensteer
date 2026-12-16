import {
  ComputerUseInstalledAppsParamsSchema,
  ComputerUseInstalledAppsResultSchema,
  DesktopUseComputerViewInputSchema,
  DesktopUseComputerViewResultSchema,
  DesktopComputerUsePermissionsResultSchema,
  DesktopLockedUseStatusSchema,
  DesktopOpenComputerUsePermissionsPanelResultSchema,
  DesktopOpenComputerUseSettingsInputSchema,
  DesktopSetLockedUseInputSchema,
} from "@opensteer/protocol/desktop";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";
import { AdHocSignedHelperError } from "../../signed-helpers/signed-helper.js";

export const handleListSetupApps =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    if (caller.kind !== "stock" || !context.options.computerUse.setupApps)
      throw new Error("Open Settings on this Mac to choose apps.");
    return ComputerUseInstalledAppsResultSchema.parse(
      await context.options.computerUse.setupApps(
        ComputerUseInstalledAppsParamsSchema.parse(envelope.input),
      ),
    );
  };
export const handleGetComputerUsePermissions =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    return DesktopComputerUsePermissionsResultSchema.parse(
      await context.options.computerUse.permissions(),
    );
  };

export const handleRequestComputerUsePermissions =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const input = DesktopOpenComputerUseSettingsInputSchema.parse(envelope.input);
    return DesktopComputerUsePermissionsResultSchema.parse(
      await context.options.computerUse.requestPermissions(input.pane),
    );
  };

export const handleGetComputerUseLockedUse =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    if (caller.kind !== "stock") {
      return {
        state: "unavailable",
        detail: "Manage Locked Use in the built-in Opensteer settings on this Mac.",
      };
    }
    return DesktopLockedUseStatusSchema.parse(
      (await context.options.computerUse.lockedUseStatus?.()) ?? {
        state: "unavailable",
        detail: "This Opensteer build does not support Locked Use.",
      },
    );
  };

export const handleSetComputerUseLockedUse =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    if (caller.kind !== "stock")
      throw new Error("Only the built-in Opensteer settings can change Locked Use.");
    const input = DesktopSetLockedUseInputSchema.parse(envelope.input);
    return DesktopLockedUseStatusSchema.parse(
      (await context.options.computerUse.setLockedUse?.(input.enabled)) ?? {
        state: "unavailable",
        detail: "This Opensteer build does not support Locked Use.",
      },
    );
  };

export const handleOpenComputerUsePermissionsPanel =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    try {
      await context.options.computerUse.verifyBundledHelper();
    } catch (error) {
      if (!(error instanceof AdHocSignedHelperError)) throw error;
      return DesktopOpenComputerUsePermissionsPanelResultSchema.parse({
        opened: false,
        reason: "unsigned-build",
      });
    }
    await context.options.computerUse.openPermissionsPanel();
    return DesktopOpenComputerUsePermissionsPanelResultSchema.parse({ opened: true });
  };

export const handleCloseComputerUsePermissionsPanel =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    await context.options.computerUse.closePermissionsPanel();
  };

export const handleOpenComputerUseSystemSettings =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const input = DesktopOpenComputerUseSettingsInputSchema.parse(envelope.input);
    await context.options.computerUse.openSystemSettings(input.pane);
  };

export const handleUseComputerViewOnThisMac =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const input = DesktopUseComputerViewInputSchema.parse(envelope.input);
    try {
      const current = await context.options.hostTransport.current();
      if (current.resolved.deploymentId !== input.deploymentId)
        return DesktopUseComputerViewResultSchema.parse({
          activated: false,
          reason: "deployment-changed",
        });
      const computerUse = context.options.computerUse;
      if (!computerUse.checkLocalComputerViewTarget || !computerUse.useComputerViewOnThisMac)
        return DesktopUseComputerViewResultSchema.parse({ activated: false, reason: "not-local" });
      const target = await computerUse.checkLocalComputerViewTarget(
        input.deploymentId,
        input.machineId,
      );
      if (!target.local)
        return DesktopUseComputerViewResultSchema.parse({
          activated: false,
          reason: target.reason,
        });
      if ((await context.options.hostTransport.current()).resolved.key !== current.resolved.key)
        return DesktopUseComputerViewResultSchema.parse({
          activated: false,
          reason: "deployment-changed",
        });
      return DesktopUseComputerViewResultSchema.parse(
        await computerUse.useComputerViewOnThisMac(input),
      );
    } catch (error) {
      context.options.computerUse.onActivationError(error);
      return DesktopUseComputerViewResultSchema.parse({ activated: false, reason: "unavailable" });
    }
  };
