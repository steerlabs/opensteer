import {
  DesktopLoopbackAuthCallbackInputSchema,
  DesktopLoopbackAuthCallbackResultSchema,
} from "@opensteer/protocol/desktop";
import {
  cancelLoopbackOAuthCallback,
  receiveLoopbackOAuthCallback,
} from "../../app/loopback-oauth-callback.js";
import {
  assertAuthorizedRenderer,
  type DesktopBridgeContext,
  type DesktopBridgeHandler,
} from "../context.js";

export const handleReceiveLoopbackAuthCallback =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const { authorizationUrl } = DesktopLoopbackAuthCallbackInputSchema.parse(envelope.input);
    const controller = new AbortController();
    const sender = event.sender;
    const cancelOnLeave = () => controller.abort();
    const navigating = (_navEvent: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame && !inPlace) cancelOnLeave();
    };
    // Free the loopback port immediately if the Electron renderer reloads,
    // crashes, or closes while a remote browser sign-in is waiting — never on
    // SPA route changes (inPlace) or subframe navigations.
    sender.once("destroyed", cancelOnLeave);
    sender.once("render-process-gone", cancelOnLeave);
    sender.on("did-start-navigation", navigating);
    try {
      const result = await receiveLoopbackOAuthCallback(
        authorizationUrl,
        (url) => context.options.portal.openAuthorization(url),
        { signal: controller.signal },
      );
      return DesktopLoopbackAuthCallbackResultSchema.parse(result);
    } finally {
      if (!sender.isDestroyed()) {
        sender.removeListener("destroyed", cancelOnLeave);
        sender.removeListener("render-process-gone", cancelOnLeave);
        sender.removeListener("did-start-navigation", navigating);
      }
    }
  };

export const handleCancelLoopbackAuthCallback =
  (context: DesktopBridgeContext): DesktopBridgeHandler =>
  async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const { authorizationUrl } = DesktopLoopbackAuthCallbackInputSchema.parse(envelope.input);
    cancelLoopbackOAuthCallback(authorizationUrl);
  };
