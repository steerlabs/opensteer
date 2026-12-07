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
 * The person present for one command: this Mac's device key must be able to sign for the
 * window's own session first, then Touch ID, then main signs. The window never holds the key.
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
    if (!sign) return { status: "unavailable" };
    const answer = await prompt(input.reason);
    if (answer !== "confirmed") return { status: answer };
    return DesktopPresenceProveResultSchema.parse({
      status: "proven",
      proof: await sign({ command: input.command, inputDigest: input.inputDigest }),
    });
  };
