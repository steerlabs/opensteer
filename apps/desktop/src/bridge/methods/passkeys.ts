import { z } from "zod";
import {
  DesktopHostedPasskeyAnswerSchema,
  DesktopHostedPasskeyCancelSchema,
  DesktopHostedPasskeyRequestSchema,
} from "@opensteer/protocol/desktop";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";
import { desktopBridgeChannels } from "../desktop-bridge-channels.js";
export function passkeyHandlers(
  context: DesktopBridgeContext,
): readonly (readonly [string, DesktopBridgeHandler])[] {
  return [
    [
      desktopBridgeChannels.passkeyAvailable,
      (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        z.undefined().parse(envelope.input);
        return context.options.passkeys?.available() ?? false;
      },
    ],
    [
      desktopBridgeChannels.passkeyPresent,
      async (event, envelope) => {
        assertAuthorizedRenderer(context, event, envelope);
        const { requestId } = z.strictObject({ requestId: z.uuid() }).parse(envelope.input);
        if (!context.options.passkeys) throw new Error("Native passkeys are unavailable.");
        await context.options.passkeys.present(event.sender, requestId);
      },
    ],
    [
      desktopBridgeChannels.passkeyHostedPerform,
      async (event, envelope) => {
        const caller = assertAuthorizedRenderer(context, event, envelope);
        if (caller.kind !== "stock")
          throw new Error("Hosted passkeys are available only in the built-in Opensteer app.");
        const input = DesktopHostedPasskeyRequestSchema.parse(envelope.input);
        if (!context.options.passkeys) return { errorName: "NotAllowedError" as const };
        return DesktopHostedPasskeyAnswerSchema.parse(
          await context.options.passkeys.performHosted(event.sender, input),
        );
      },
    ],
    [
      desktopBridgeChannels.passkeyHostedCancel,
      (event, envelope) => {
        const caller = assertAuthorizedRenderer(context, event, envelope);
        if (caller.kind !== "stock")
          throw new Error("Hosted passkeys are available only in the built-in Opensteer app.");
        const input = DesktopHostedPasskeyCancelSchema.parse(envelope.input);
        context.options.passkeys?.cancelHosted(event.sender, input);
      },
    ],
  ];
}
