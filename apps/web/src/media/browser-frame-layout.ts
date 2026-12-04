import type { BrowserFrameView } from "@opensteer/client/host";
import type { BrowserSurfaceId } from "@opensteer/core";
import { MediaCodec } from "@opensteer/media";
import {
  browserFrameContentRect,
  browserFrameCornerRadii,
} from "@opensteer/shared/browserPresentation";
import type { ViewerSurfaceSnapshot } from "./media-viewer-client.js";

const EMPTY_FRAME_DATA = new ArrayBuffer(0);

/**
 * Builds a zero-byte `BrowserFrameView` carrying the exact viewport, raster,
 * and geometry revision of the live picture currently painted by the Media
 * Viewer Worker. Used by pointer mapping, IME caret, context menus, autofill
 * boxes, and Fit-page detection so input coordinates stay locked to pixels.
 */
export function mediaSnapshotToFrameView(
  surfaceId: BrowserSurfaceId,
  snapshot: ViewerSurfaceSnapshot | null,
): BrowserFrameView | null {
  const config = snapshot?.config;
  if (!snapshot?.hasLiveFrame || !config) return null;
  const geometryRevision = snapshot.displayedGeometryRevision ?? config.geometryRevision;
  const captureWidth = config.crop?.width ?? config.viewportWidth;
  const captureHeight = config.crop?.height ?? config.viewportHeight;
  return {
    data: EMPTY_FRAME_DATA,
    header: {
      encoding: config.codec === MediaCodec.JPEG ? "jpeg" : "h264",
      frameId: Math.max(1, snapshot.displayedEpoch ?? config.epoch),
      geometryRevision,
      rasterWidth: config.captureWidth,
      rasterHeight: config.captureHeight,
      surfaceId,
      viewportWidth: config.viewportWidth,
      viewportHeight: config.viewportHeight,
      ...(config.captureRevision !== undefined || config.crop
        ? {
            capture: {
              width: captureWidth,
              height: captureHeight,
              revision: config.captureRevision ?? config.epoch,
            },
          }
        : {}),
    },
  };
}

/**
 * Updates `.browser-frame` CSS layout variables on `canvas.parentElement` so
 * the `<canvas>`, stale cover, and crop cue align pixel-for-pixel with
 * `normalizedBrowserFramePoint`.
 */
export function applyBrowserFrameLayout(
  canvas: HTMLCanvasElement,
  frame: BrowserFrameView | null,
  allowUpscale = false,
): void {
  const stage = canvas.parentElement;
  if (!stage) return;
  if (!frame) {
    delete stage.dataset.croppedRight;
    delete stage.dataset.croppedBottom;
    for (const key of ["left", "top", "width", "height", "aspect"]) {
      stage.style.removeProperty(`--browser-frame-${key}`);
    }
    stage.style.removeProperty("--browser-region-radius");
    return;
  }
  const { header } = frame;
  const region = header.capture ?? { width: header.rasterWidth, height: header.rasterHeight };
  stage.style.setProperty("--browser-frame-aspect", `${region.width} / ${region.height}`);
  stage.dataset.croppedRight = String(region.width < header.viewportWidth && !!header.capture);
  stage.dataset.croppedBottom = String(region.height < header.viewportHeight && !!header.capture);
  const box = { left: 0, top: 0, width: stage.clientWidth, height: stage.clientHeight };
  const rect = browserFrameContentRect(
    box,
    header.rasterWidth,
    header.rasterHeight,
    header.capture,
    "top",
    allowUpscale,
  );
  if (!rect) return;
  for (const [key, value] of Object.entries(rect)) {
    stage.style.setProperty(`--browser-frame-${key}`, `${value}px`);
  }
  stage.style.setProperty(
    "--browser-region-radius",
    browserFrameCornerRadii(box, rect)
      .map((radius) => `${radius}px`)
      .join(" "),
  );
}
