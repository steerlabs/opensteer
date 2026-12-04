import {
  readBrowserPicture,
  type BrowserPictureStatus,
  type HostClient,
} from "@opensteer/client/host";
import { useMemo } from "react";
import type {
  ViewerSurfaceSnapshot,
  WebMediaViewerClient,
} from "../../media/media-viewer-client.js";
import { acquireWebMediaViewer } from "../../media/media-viewer-registry.js";

/** What draws a browser view's pictures: the media viewer, or what stands in for it in a mock. */
export type BrowserPictureSource = Pick<WebMediaViewerClient, "attachCanvas">;

const registered = new WeakMap<HostClient, BrowserPictureSource>();

/** A client without a media link (the mock Home) draws its pictures through `source` instead. */
export function registerBrowserPictureSource(
  hostClient: HostClient,
  source: BrowserPictureSource,
): void {
  registered.set(hostClient, source);
}

/** The one source of this client's browser pictures, or null where nothing can draw them. */
export function browserPictureSource(hostClient: HostClient): BrowserPictureSource | null {
  return registered.get(hostClient) ?? acquireWebMediaViewer(hostClient);
}

export function useBrowserPictureSource(
  hostClient: HostClient,
  enabled = true,
): BrowserPictureSource | null {
  return useMemo(() => (enabled ? browserPictureSource(hostClient) : null), [enabled, hostClient]);
}

/**
 * A media subscription as the view rules read it, read the same way as on mobile
 * (`readBrowserPicture`): a poster or decoded frame on the canvas is a picture to show, and a tab
 * that sleeps or a credential being refreshed is no failure.
 */
export function browserPictureStatus(
  snapshot: ViewerSurfaceSnapshot | null,
): BrowserPictureStatus | null {
  if (!snapshot) return null;
  return readBrowserPicture({
    phase: snapshot.phase,
    reason: snapshot.reason,
    stale: snapshot.stale,
    hasPicture: snapshot.picture !== "none",
  });
}

/**
 * What a view says when this browser cannot play a tab's picture, and why. Retry cannot help, so
 * none is offered.
 */
export function browserPictureUnplayable(reason: string): {
  readonly title: string;
  readonly detail: string;
} {
  return {
    title: "This browser can’t play the page’s picture",
    detail:
      reason === "decoder-unsupported"
        ? "It has no decoder for the page’s video (H.264)."
        : reason === "media-plane-unsupported"
          ? "Its picture decoder stopped working."
          : reason,
  };
}
