import { AccountRequestError } from "@opensteer/client/connections";
import {
  DesktopAccessRefusedSchema,
  DesktopMainComputerChoiceInputSchema,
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

/** "Start new on this Mac": only once the account's main computer hasn't renewed its lease. */
export const handleStartNewHere =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const { deploymentId, fromKept } = DesktopMainComputerChoiceInputSchema.parse(envelope.input);
    try {
      return DesktopStartNewHereResultSchema.parse(
        await moves(context, event).startNewHere(deploymentId, fromKept),
      );
    } catch (error) {
      // Only a confirmed Account refusal has words for the window. A lost answer stays uncertain.
      if (error instanceof AccountRequestError && error.status === 409 && error.code === "conflict")
        return DesktopAccessRefusedSchema.parse({ refused: error.message });
      throw error;
    }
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
