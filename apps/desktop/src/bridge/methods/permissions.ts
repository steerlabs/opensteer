import {
  DesktopDevicePermissionsSchema,
  DesktopPermissionGuideFitInputSchema,
  DesktopPermissionGuideSchema,
  DesktopTurnOnPermissionsInputSchema,
} from "@opensteer/protocol/desktop";
import type { IpcMainInvokeEvent } from "electron";
import {
  assertAuthorizedRenderer,
  trackRenderer,
  type BridgeEnvelope,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

export const handleDevicePermissions =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    if (context.watchPermissionSender) context.watchPermissionSender(event.sender);
    else trackRenderer(context.permissionSenders, event.sender);
    return DesktopDevicePermissionsSchema.parse(await context.options.permissions.read());
  };

/** The page names permissions only: the settings page and the app dragged into it are main's. */
export const handleTurnOnPermissions =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const input = DesktopTurnOnPermissionsInputSchema.parse(envelope.input);
    await context.options.permissions.turnOn(input.permissions, input.plugin);
  };

/** What the guide shows and does is its own page's, not any other page this app draws. */
function assertPermissionGuide(
  context: DesktopBridgeContext,
  event: IpcMainInvokeEvent,
  envelope: BridgeEnvelope,
): void {
  assertAuthorizedRenderer(context, event, envelope);
  if (!context.options.permissions.guide.shows(event.sender))
    throw new Error("Only the permission guide may do this.");
}

export const handlePermissionGuide =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertPermissionGuide(context, event, envelope);
    trackRenderer(context.permissionGuideSenders, event.sender);
    return DesktopPermissionGuideSchema.nullable().parse(
      context.options.permissions.guide.current(),
    );
  };

/** A native drag of the app the guide's step is about. The file is main's to name. */
export const handlePermissionGuideStartDrag =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertPermissionGuide(context, event, envelope);
    const { guide } = context.options.permissions;
    const item = guide.dragItem();
    if (!item) return;
    const icon = await guide.dragIcon(item.file);
    if (event.sender.isDestroyed?.()) return;
    event.sender.startDrag({ file: item.file, icon });
  };

export const handlePermissionGuideClose =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertPermissionGuide(context, event, envelope);
    context.options.permissions.guide.close();
  };

export const handlePermissionGuideFit =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertPermissionGuide(context, event, envelope);
    context.options.permissions.guide.fit(
      DesktopPermissionGuideFitInputSchema.parse(envelope.input).height,
    );
  };
