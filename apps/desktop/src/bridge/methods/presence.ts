import { presenceReason } from "@opensteer/client/host";
import { presenceInputDigest } from "@opensteer/core";
import {
  DesktopPresenceProveInputSchema,
  DesktopPresenceProveResultSchema,
  type DesktopPresenceProveInput,
  type DesktopPresenceProveResult,
} from "@opensteer/protocol/desktop";
import { presenceWindowDevice } from "../../app/presence-window.js";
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
 *
 * Given the whole command, main reads it itself: it signs that command's digest and no other,
 * the prompt says what main reads in it, and a Touch ID for a change to one device covers the
 * next few changes to that device in the same session (`presence-window.ts`). A window that
 * sends only the command's name and digest (an older one) has them signed as named, and is asked
 * every time.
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
    const asked = presenceAsk(input);
    if (!asked) return { status: "unavailable" };
    const sign = await context.options.runner
      .presenceSigner(input.deploymentId, input.sessionId)
      .catch(() => null);
    const window = context.options.presenceWindow;
    const scope =
      window && sign && asked.device
        ? { deploymentId: input.deploymentId, sessionId: input.sessionId, device: asked.device }
        : null;
    if (!scope || !window?.covers(scope)) {
      const ask = () =>
        prompt({
          reason: asked.reason,
          deploymentId: input.deploymentId,
          sessionId: input.sessionId,
          canSign: sign !== null,
        });
      const answer = await (scope && window ? window.confirm(scope, ask) : ask());
      if (answer !== "confirmed") return { status: answer };
    }
    if (!sign) return { status: "unavailable" };
    try {
      return DesktopPresenceProveResultSchema.parse({
        status: "proven",
        proof: await sign({ command: input.command, inputDigest: input.inputDigest }),
      });
    } catch {
      // Asked, but nothing signed: never a throw, which the window reads as an older app refusing
      // `subject` and asks again without it.
      return { status: "unavailable" };
    }
  };

/**
 * What the person is asked to confirm. Given the whole command, main reads it: the `command` and
 * digest the window names must be its own (else nothing is asked or signed: null), and the
 * words are main's, from the command and the names the window shows its devices by.
 */
function presenceAsk(
  input: DesktopPresenceProveInput,
): { readonly reason: string; readonly device: string | null } | null {
  const { subject } = input;
  if (!subject) return { reason: input.reason, device: null };
  if (subject.type !== input.command || presenceInputDigest(subject.input) !== input.inputDigest)
    return null;
  const names = subject.names ?? {};
  return {
    reason: presenceReason({ type: subject.type, input: subject.input }, (id) =>
      Object.hasOwn(names, id) ? (names[id] ?? null) : null,
    ),
    device: presenceWindowDevice(subject),
  };
}
