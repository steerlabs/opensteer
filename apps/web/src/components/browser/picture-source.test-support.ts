import type { BrowserFrameView } from "@opensteer/client/host";
import type { ViewerSurfaceSnapshot } from "../../media/media-viewer-client.js";
import type { BrowserPictureSource } from "./browser-picture.js";
import { mockPictureSource } from "./mock-picture-source.js";

/**
 * A picture source a test drives by hand, drawn the way the mock Home's are: `show` puts the next
 * picture of one session's tab on screen (live once drawn), and `show(null)` leaves the last one
 * stale, as a subscription that has lost its picture does.
 */
export function scriptedPictures(): {
  readonly source: BrowserPictureSource;
  show(frame: BrowserFrameView | null, sessionId?: string): void;
} {
  let current: {
    readonly sessionId: string;
    readonly picture: {
      readonly image: Uint8Array<ArrayBuffer>;
      readonly geometry: BrowserFrameView["header"];
    };
  } | null = null;
  let session = "browser-a";
  const listeners = new Set<() => void>();
  const source = mockPictureSource({
    mockBrowserPicture: (sessionId, surfaceId) =>
      current?.sessionId === sessionId && current.picture.geometry.surfaceId === surfaceId
        ? current.picture
        : null,
    subscribeBrowserWatch: (_sessionId, _surfaceId, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    source,
    show(frame, sessionId = session) {
      session = sessionId;
      current = frame
        ? { sessionId, picture: { image: new Uint8Array([0x89, 0x50]), geometry: frame.header } }
        : null;
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

/**
 * Wraps a source so a test can say what the media link would: a subscription that lost its
 * picture (`stale`) or one the Host gave up on (`fail`). `attaches` counts subscriptions, so a
 * Retry shows as one more.
 */
export function controlledPictures(base: BrowserPictureSource): {
  readonly source: BrowserPictureSource;
  readonly attaches: () => number;
  stale(): void;
  fail(reason: string): void;
} {
  let attaches = 0;
  const live = new Set<{
    last: ViewerSurfaceSnapshot | null;
    readonly onState: (snapshot: ViewerSurfaceSnapshot) => void;
  }>();
  const tell = (change: Partial<ViewerSurfaceSnapshot>) => {
    for (const attachment of live)
      if (attachment.last) attachment.onState({ ...attachment.last, ...change });
  };
  return {
    attaches: () => attaches,
    source: {
      attachCanvas(canvas, options) {
        attaches += 1;
        const attachment = {
          last: null as ViewerSurfaceSnapshot | null,
          onState: options.onState,
        };
        live.add(attachment);
        const inner = base.attachCanvas(canvas, {
          ...options,
          onState: (snapshot) => {
            attachment.last = snapshot;
            options.onState(snapshot);
          },
        });
        return {
          ...inner,
          detach: () => {
            live.delete(attachment);
            inner.detach();
          },
        };
      },
    },
    stale: () => tell({ phase: "connecting", stale: true }),
    fail: (reason) => tell({ phase: "failed", stale: true, reason }),
  };
}
