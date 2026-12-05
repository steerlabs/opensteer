import {
  readBrowserPicture,
  type BrowserFrameView,
  type BrowserPictureStatus,
} from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol/browser";
import type { NativeMediaStatePayload } from "../computers/phone-display-native.js";

/**
 * The media subscription as the browser view rules read it, read the same way as on the web
 * (`readBrowserPicture`). A picture counts as live only once a frame of the current subscription
 * is decoded; a kept frame, the poster (which the native surface counts in `hasPicture`) or the
 * Home's still of the tab is a picture to show while stale, never a live one. A sleeping tab and
 * a media credential being refreshed are no failure.
 */
export function mediaPictureStatus(
  state: NativeMediaStatePayload | null,
  still: boolean,
): BrowserPictureStatus {
  return readBrowserPicture({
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
  tabId: string,
): BrowserFrameView | null {
  if (state?.geometryRevision === undefined) return null;
  const { viewportWidth, viewportHeight } = state;
  const rasterWidth = state.captureWidth ?? viewportWidth;
  const rasterHeight = state.captureHeight ?? viewportHeight;
  if (!viewportWidth || !viewportHeight || !rasterWidth || !rasterHeight) return null;
  const surfaceId = BrowserSurfaceIdSchema.safeParse(tabId);
  if (!surfaceId.success) return null;
  const cropped =
    state.captureRevision !== undefined ||
    (state.cropWidth !== undefined && state.cropHeight !== undefined);
  return {
    header: {
      geometryRevision: state.geometryRevision,
      rasterWidth,
      rasterHeight,
      surfaceId: surfaceId.data,
      viewportWidth,
      viewportHeight,
      ...(cropped
        ? {
            capture: {
              width: state.cropWidth ?? viewportWidth,
              height: state.cropHeight ?? viewportHeight,
              revision: state.captureRevision ?? 0,
            },
          }
        : {}),
    },
  };
}
