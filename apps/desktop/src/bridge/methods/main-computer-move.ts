import {
  DesktopMainComputerChoiceInputSchema,
  DesktopRestoreHereResultSchema,
  DesktopStartNewHereResultSchema,
} from "@opensteer/protocol/desktop";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

function moves(context: DesktopBridgeContext, event: Electron.IpcMainInvokeEvent) {
  if (!context.options.isWorkspaceContents?.(event.sender))
    throw new Error("Only the application window may move Opensteer to this Mac.");
  const service = context.options.mainComputerMoves;
  if (!service) throw new Error("Moving Opensteer to this Mac isn't available.");
  return service;
}

/** "Restore Opensteer here?": Touch ID in main, then the restore goes on by itself. */
export const handleRestoreHere =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const { deploymentId } = DesktopMainComputerChoiceInputSchema.parse(envelope.input);
    return DesktopRestoreHereResultSchema.parse({
      outcome: await moves(context, event).restoreHere(deploymentId),
    });
  };

/** "Start new on this Mac": only once the account abandons its Opensteer without a backup. */
export const handleStartNewHere =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const { deploymentId } = DesktopMainComputerChoiceInputSchema.parse(envelope.input);
    return DesktopStartNewHereResultSchema.parse(
      await moves(context, event).startNewHere(deploymentId),
    );
  };

export const handleCancelRestoreWait =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    moves(context, event).cancelRestoreWait();
    return undefined;
  };

/** After downloads that never authenticated: download Opensteer again. */
export const handleRetryMoveHere =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    await moves(context, event).retryMoveHere();
    return undefined;
  };

/** Stop moving Opensteer here: cancelled at the account, then stopped on its word. */
export const handleCancelMoveHere =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    await moves(context, event).cancelMoveHere();
    return undefined;
  };

export const handleDismissMainComputerNotice =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    moves(context, event).dismissNotice();
    return undefined;
  };
