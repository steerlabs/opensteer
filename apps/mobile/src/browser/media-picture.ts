import {
  readMediaPicture,
  type BrowserFrameView,
  type BrowserPictureGeometry,
  type MediaPictureStatus,
} from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol/browser";
import type { NativeMediaStatePayload } from "../computers/phone-display-native.js";

/**
 * The media subscription as the browser view rules read it, read the same way as on the web
 * (`readMediaPicture`). A picture counts as live only once a frame of the current subscription
 * is decoded; a kept frame, the poster (which the native surface counts in `hasPicture`) or the
 * Home's still of the tab is a picture to show while stale, never a live one. A sleeping tab and
 * a media credential being refreshed are no failure.
 */
export function mediaPictureStatus(
  state: NativeMediaStatePayload | null,
  still: boolean,
): MediaPictureStatus {
  return readMediaPicture({
    phase: state?.phase ?? "connecting",
    reason: state?.reason,
    stale: state?.stale ?? true,
    hasPicture: state?.hasPicture === true || still,
  });
}

/**
 * The geometry of the decoded frame the media surface shows, which input maps onto: none while it
 * shows only a poster or nothing, and none without the geometry revision a touch must carry.
 */
export function mediaPictureGeometry(
  state: NativeMediaStatePayload | null,
): Omit<BrowserPictureGeometry, "surfaceId"> | null {
  if (state?.geometryRevision === undefined || state.phase === "protected") return null;
  const { geometryRevision, viewportWidth, viewportHeight } = state;
  const rasterWidth = state.captureWidth ?? viewportWidth;
  const rasterHeight = state.captureHeight ?? viewportHeight;
  if (!viewportWidth || !viewportHeight || !rasterWidth || !rasterHeight) return null;
  // An uncropped Electron frame still carries a capture revision for input and cursor hints.
  const hasCapture = state.captureRevision !== undefined || state.cropWidth !== undefined;
  return {
    geometryRevision,
    rasterWidth,
    rasterHeight,
    viewportWidth,
    viewportHeight,
    ...(hasCapture
      ? {
          capture: {
            width: state.cropWidth ?? viewportWidth,
            height: state.cropHeight ?? viewportHeight,
            revision: state.captureRevision ?? 0,
          },
        }
      : {}),
  };
}

export function browserMediaPicture(
  state: NativeMediaStatePayload | null,
  tabId: string,
): BrowserFrameView | null {
  const geometry = mediaPictureGeometry(state);
  const surfaceId = BrowserSurfaceIdSchema.safeParse(tabId);
  return geometry && surfaceId.success
    ? { header: { ...geometry, surfaceId: surfaceId.data } }
    : null;
}
