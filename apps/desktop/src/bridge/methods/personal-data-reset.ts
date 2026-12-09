import { DesktopPersonalOldDataStateSchema } from "@opensteer/protocol/desktop";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

export const handleOldPersonalData =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    return DesktopPersonalOldDataStateSchema.nullable().parse(
      context.options.personalDataReset?.oldData() ?? null,
    );
  };

/** Plans erasing this Mac's own Opensteer, so Start fresh can carry it out. */
export const handlePrepareErase =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    if (!context.options.isWorkspaceContents?.(event.sender))
      throw new Error("Only the application window may erase this Mac's Opensteer.");
    const prepare = context.options.personalDataReset?.prepareErase;
    if (!prepare) throw new Error("Erasing this Mac's Opensteer is unavailable.");
    return DesktopPersonalOldDataStateSchema.parse(await prepare());
  };

/** The person closed Erase without it: the plan goes. */
export const handleCancelErase =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    context.options.personalDataReset?.cancelErase?.();
  };

export const handleStartFresh =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    if (!context.options.isWorkspaceContents?.(event.sender))
      throw new Error("Only the application window may start fresh.");
    if (!context.options.personalDataReset) throw new Error("Personal data reset is unavailable.");
    return (await context.options.personalDataReset.startFresh()) ?? undefined;
  };
