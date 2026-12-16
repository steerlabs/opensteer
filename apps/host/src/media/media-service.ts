import type { BrowserService } from "../browser/browser-service.js";
import { mediaCloseCodes, type MediaHubOptions } from "./media-hub.js";

type MediaHandlers = Pick<
  MediaHubOptions,
  | "authorizeViewer"
  | "startProducer"
  | "stopProducer"
  | "onPoster"
  | "onProducerState"
  | "onProducerFailure"
>;

export function mediaRouter(
  browser: () => BrowserService,
  display?: () => MediaHandlers | undefined,
): MediaHandlers {
  return {
    authorizeViewer: async (input) => {
      if (input.target.kind === "browser")
        return browser().authorizeMediaViewer({ ...input, ...input.target });
      return (
        display?.()?.authorizeViewer(input) ?? {
          allowed: false,
          code: mediaCloseCodes.accessEnded,
          reason: "Display not found",
        }
      );
    },
    startProducer: async (request) => {
      if (request.target.kind === "browser")
        return browser().startMediaStream({ ...request, ...request.target });
      const native = display?.();
      if (!native) throw new Error("Display producer unavailable");
      return native.startProducer(request);
    },
    stopProducer: async (request) => {
      if (request.target.kind === "browser")
        return browser().stopMediaStream({ ...request, ...request.target });
      await display?.()?.stopProducer(request);
    },
    onPoster: (poster) => {
      // Browser posters, including final frames, have no per-frame privacy verdict.
      if (poster.target.kind === "display") display?.()?.onPoster?.(poster);
    },
    onProducerState: (stream, state) => {
      if (stream.target.kind === "display") display?.()?.onProducerState?.(stream, state);
      else if (state.state === "protected" || state.state === "live") {
        browser().tabMediaProtection(
          stream.target.sessionId,
          stream.target.surfaceId,
          state.state === "protected",
        );
      }
    },
    onProducerFailure: (stream, reason, terminalState) => {
      if (stream.target.kind === "display")
        display?.()?.onProducerFailure?.(stream, reason, terminalState);
    },
  };
}
