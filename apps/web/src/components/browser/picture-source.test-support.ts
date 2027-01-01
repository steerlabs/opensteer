import type { BrowserFrameView } from "@opensteer/client/host";
import { mediaTargetKey } from "@opensteer/client/media";
import { MediaCodec, type MediaSubscribeTarget } from "@opensteer/media";
import type { ViewerSurfaceSnapshot } from "../../media/media-viewer-client.js";
import type { MediaPictureSource } from "./browser-picture.js";
import { mockPictureSource } from "./mock-picture-source.js";

/**
 * A picture source a test drives by hand, drawn the way the mock Home's are: `show` puts the next
 * picture of one session's tab on screen (live once drawn), and `show(null)` leaves the last one
 * stale, as a subscription that has lost its picture does.
 */
export function scriptedPictures(): {
  readonly source: MediaPictureSource;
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
    mockMediaPicture: (target) =>
      target.kind === "browser" &&
      current?.sessionId === target.sessionId &&
      current.picture.geometry.surfaceId === target.surfaceId
        ? current.picture
        : null,
    subscribeMockMedia: (_target, listener) => {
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
export function controlledPictures(base: MediaPictureSource): {
  readonly source: MediaPictureSource;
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

interface ViewerAttachment {
  readonly target: MediaSubscribeTarget;
  readonly mode: "control" | "watch";
  detached: boolean;
  last: ViewerSurfaceSnapshot;
  readonly onState: (snapshot: ViewerSurfaceSnapshot) => void;
}

/**
 * A media viewer a test speaks for, for any target and without drawing: every canvas attached is
 * one subscription (`attached` lists them, newest last), and the test says what the media link
 * would tell them — a frame drawn with its CONFIG geometry (`draw`), a state of the Host's
 * (`state`) or a poster — to every live subscription of one target, or of all.
 */
export function viewerPictures(): {
  readonly source: MediaPictureSource;
  readonly attached: () => readonly Readonly<ViewerAttachment>[];
  draw(
    picture: { readonly width: number; readonly height: number; readonly geometryRevision: number },
    target?: MediaSubscribeTarget,
  ): void;
  state(
    change: Pick<ViewerSurfaceSnapshot, "phase" | "stale"> & { readonly reason?: string },
    target?: MediaSubscribeTarget,
  ): void;
  poster(target?: MediaSubscribeTarget): void;
} {
  let attachments = 0;
  const all: ViewerAttachment[] = [];
  const tell = (
    target: MediaSubscribeTarget | undefined,
    change: (last: ViewerSurfaceSnapshot, attachment: ViewerAttachment) => ViewerSurfaceSnapshot,
  ) => {
    for (const attachment of all) {
      if (attachment.detached) continue;
      if (target && mediaTargetKey(target) !== mediaTargetKey(attachment.target)) continue;
      attachment.last = change(attachment.last, attachment);
      attachment.onState(attachment.last);
    }
  };
  return {
    attached: () => all,
    source: {
      attachCanvas(_canvas, { mode, onState, target }) {
        const attachment: ViewerAttachment = {
          target,
          mode,
          detached: false,
          onState,
          last: {
            key: `viewer_${++attachments}`,
            phase: "connecting",
            stale: true,
            picture: "none",
            config: null,
            displayedEpoch: null,
            displayedGeometryRevision: null,
          },
        };
        all.push(attachment);
        onState(attachment.last);
        return {
          resize: () => undefined,
          setVisible: () => undefined,
          detach: () => {
            attachment.detached = true;
          },
        };
      },
    },
    draw({ width, height, geometryRevision }, target) {
      tell(target, (last, attachment) => ({
        key: last.key,
        phase: "live",
        stale: false,
        picture: "frame",
        config: {
          epoch: geometryRevision,
          codec: MediaCodec.H264_ANNEX_B,
          viewportWidth: width,
          viewportHeight: height,
          captureWidth: width,
          captureHeight: height,
          deviceScaleFactor: 1,
          geometryRevision,
          ...(attachment.target.kind === "display" ? { displayWindow: true as const } : {}),
        },
        displayedEpoch: geometryRevision,
        displayedGeometryRevision: geometryRevision,
      }));
    },
    state(change, target) {
      tell(target, (last) => {
        const { reason: _reason, ...rest } = last;
        const next: ViewerSurfaceSnapshot = {
          ...rest,
          ...change,
          ...(change.reason !== undefined ? { reason: change.reason } : {}),
        };
        // A protected picture leaves the canvas, as the decode worker clears it.
        return change.phase === "protected"
          ? {
              ...next,
              picture: "none",
              config: null,
              displayedEpoch: null,
              displayedGeometryRevision: null,
            }
          : next;
      });
    },
    poster(target) {
      tell(target, (last) =>
        last.picture === "none"
          ? { ...last, picture: "poster", posterSize: { width: 640, height: 400 } }
          : last,
      );
    },
  };
}
