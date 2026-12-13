import type { BrowserFrameView } from "@opensteer/client/host";
import type { BrowserSurfaceId } from "@opensteer/core";
import {
  browserFrameCornerRadii,
  browserPictureContentRect,
  type BrowserFrameRect,
} from "@opensteer/shared/browserPresentation";
import type { ViewerSurfaceSnapshot } from "./media-viewer-client.js";

/** The picture a media canvas drew: its CONFIG's capture size and geometry revision. */
export interface DrawnMediaPicture {
  readonly width: number;
  readonly height: number;
  readonly geometryRevision: number;
}

/**
 * The geometry of the frame on a media canvas, for any target, as its CONFIG says; null while it
 * shows no frame (nothing, or only a poster). Input is mapped onto this picture's size and names
 * it by its revision: a browser's `BrowserFrameView`, a Mac window's display `geometry`.
 */
export function drawnMediaPicture(
  snapshot: ViewerSurfaceSnapshot | null,
): DrawnMediaPicture | null {
  const config = snapshot?.config;
  if (snapshot?.picture !== "frame" || !config) return null;
  return {
    width: config.captureWidth,
    height: config.captureHeight,
    geometryRevision: snapshot.displayedGeometryRevision ?? config.geometryRevision,
  };
}

/**
 * Builds the `BrowserFrameView` carrying the exact viewport, raster, and
 * geometry revision of the picture currently painted by the Media Viewer Worker. Used by pointer mapping, IME caret, context menus, autofill
 * boxes, and Fit-page detection so input coordinates stay locked to pixels.
 */
export function mediaSnapshotToFrameView(
  surfaceId: BrowserSurfaceId,
  snapshot: ViewerSurfaceSnapshot | null,
): BrowserFrameView | null {
  const drawn = drawnMediaPicture(snapshot);
  const config = snapshot?.config;
  if (!drawn || !config) return null;
  return frameFromConfig(surfaceId, config, drawn.geometryRevision);
}

/** Layout may use a poster's aspect before CONFIG. Posters never supply input geometry. */
export function posterFrameLayout(
  surfaceId: BrowserSurfaceId,
  snapshot: ViewerSurfaceSnapshot,
): BrowserFrameView | null {
  if (snapshot.picture !== "poster") return null;
  if (snapshot.config)
    return frameFromConfig(surfaceId, snapshot.config, snapshot.config.geometryRevision);
  const size = snapshot.posterSize;
  if (!size) return null;
  return {
    header: {
      surfaceId,
      geometryRevision: 0,
      rasterWidth: size.width,
      rasterHeight: size.height,
      viewportWidth: size.width,
      viewportHeight: size.height,
    },
  };
}

function frameFromConfig(
  surfaceId: BrowserSurfaceId,
  config: NonNullable<ViewerSurfaceSnapshot["config"]>,
  geometryRevision: number,
): BrowserFrameView {
  const captureWidth = config.crop?.width ?? config.viewportWidth;
  const captureHeight = config.crop?.height ?? config.viewportHeight;
  return {
    header: {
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
): BrowserFrameRect | null {
  const stage = canvas.parentElement;
  if (!stage) return null;
  if (!frame) {
    delete stage.dataset.croppedRight;
    delete stage.dataset.croppedBottom;
    for (const key of ["left", "top", "width", "height", "aspect"]) {
      stage.style.removeProperty(`--browser-frame-${key}`);
    }
    stage.style.removeProperty("--browser-region-radius");
    return null;
  }
  const { header } = frame;
  const region = header.capture ?? { width: header.rasterWidth, height: header.rasterHeight };
  // Read stage geometry before writing CSS variables/attributes to avoid write-before-read reflows.
  const bounds = stage.getBoundingClientRect();
  const box = {
    left: 0,
    top: 0,
    width: stage.clientWidth || bounds.width,
    height: stage.clientHeight || bounds.height,
  };
  const set = (name: string, value: string) => {
    if (stage.style.getPropertyValue(name) !== value) stage.style.setProperty(name, value);
  };
  set("--browser-frame-aspect", `${region.width} / ${region.height}`);
  const right = String(region.width < header.viewportWidth && !!header.capture);
  const bottom = String(region.height < header.viewportHeight && !!header.capture);
  if (stage.dataset.croppedRight !== right) stage.dataset.croppedRight = right;
  if (stage.dataset.croppedBottom !== bottom) stage.dataset.croppedBottom = bottom;
  const rect = browserPictureContentRect(box, header, allowUpscale);
  if (!rect) return null;
  for (const [key, value] of Object.entries(rect)) {
    set(`--browser-frame-${key}`, `${value}px`);
  }
  set(
    "--browser-region-radius",
    browserFrameCornerRadii(box, rect)
      .map((radius) => `${radius}px`)
      .join(" "),
  );
  return rect;
}
