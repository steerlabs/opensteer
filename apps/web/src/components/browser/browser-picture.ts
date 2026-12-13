import { readMediaPicture, type HostClient, type MediaPictureStatus } from "@opensteer/client/host";
import { useCallback, useSyncExternalStore } from "react";
import type {
  ViewerSurfaceSnapshot,
  WebMediaViewerClient,
} from "../../media/media-viewer-client.js";
import {
  acquireWebMediaViewer,
  subscribeWebMediaViewer,
} from "../../media/media-viewer-registry.js";

/**
 * What draws a view's media pictures (a browser tab, a Mac window): the media viewer, or what
 * stands in for it in a mock.
 */
export type MediaPictureSource = Pick<WebMediaViewerClient, "attachCanvas">;

const registered = new WeakMap<HostClient, MediaPictureSource>();

/** A client without a media link (the mock Home) draws its pictures through `source` instead. */
export function registerMediaPictureSource(
  hostClient: HostClient,
  source: MediaPictureSource,
): void {
  registered.set(hostClient, source);
}

/** The one source of this client's media pictures, or null where nothing can draw them. */
export function mediaPictureSource(hostClient: HostClient): MediaPictureSource | null {
  return registered.get(hostClient) ?? acquireWebMediaViewer(hostClient);
}

export function useMediaPictureSource(
  hostClient: HostClient,
  enabled = true,
): MediaPictureSource | null {
  const subscribe = useCallback(
    (listener: () => void) =>
      enabled ? subscribeWebMediaViewer(hostClient, listener) : () => undefined,
    [enabled, hostClient],
  );
  const getSnapshot = useCallback(
    () => (enabled ? mediaPictureSource(hostClient) : null),
    [enabled, hostClient],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

/**
 * A media subscription as the view rules read it, read the same way as on mobile
 * (`readMediaPicture`): a poster or decoded frame on the canvas is a picture to show, a target
 * that sleeps or a credential being refreshed is no failure, and a protected picture shows nothing.
 */
export function viewerPictureStatus(
  snapshot: ViewerSurfaceSnapshot | null,
): MediaPictureStatus | null {
  if (!snapshot) return null;
  return readMediaPicture({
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
