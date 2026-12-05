import type { BrowserService } from "../browser/browser-service.js";
import type { MediaHubOptions } from "./media-hub.js";

export function browserMediaRouter(
  browser: () => BrowserService,
): Pick<MediaHubOptions, "authorizeViewer" | "startProducer" | "stopProducer" | "onPoster"> {
  return {
    authorizeViewer: (input) => browser().authorizeMediaViewer(input),
    startProducer: (request) => browser().startMediaStream(request),
    stopProducer: (request) => browser().stopMediaStream(request),
    onPoster: ({ surfaceId, documentId, payload }) =>
      browser().keepTabPoster(surfaceId, documentId, payload),
  };
}
