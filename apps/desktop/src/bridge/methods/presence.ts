import {
  DesktopPresenceProveInputSchema,
  DesktopPresenceProveResultSchema,
  type DesktopPresenceProveResult,
} from "@opensteer/protocol/desktop";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

/**
 * The person present for one command: where this Mac's device key can sign for the window's own
 * session, Touch ID, then main signs; on a Mac without Touch ID (or a window session no device
 * key signs for), the person signs in to their account again and the Home marks that session
 * present, so the window sends the command once more without a proof. The window never holds
 * the key.
 */
export const handleProvePresence =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope): Promise<DesktopPresenceProveResult> => {
    assertAuthorizedRenderer(context, event, envelope);
    if (!context.options.isWorkspaceContents?.(event.sender))
      throw new Error("Only the application window may confirm it's you.");
    const input = DesktopPresenceProveInputSchema.parse(envelope.input);
    const prompt = context.options.presencePrompt;
    if (!prompt) return { status: "unavailable" };
    const sign = await context.options.runner
      .presenceSigner(input.deploymentId, input.sessionId)
      .catch(() => null);
    const answer = await prompt({
      reason: input.reason,
      deploymentId: input.deploymentId,
      sessionId: input.sessionId,
      canSign: sign !== null,
    });
    if (answer !== "confirmed") return { status: answer };
    if (!sign) return { status: "unavailable" };
    return DesktopPresenceProveResultSchema.parse({
      status: "proven",
      proof: await sign({ command: input.command, inputDigest: input.inputDigest }),
    });
  };
