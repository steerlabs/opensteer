import type { BrowserSurfaceId } from "@opensteer/protocol/browser";
import type { SurfaceLedger } from "./surface-ledger.js";

/** What a picture of a page shows now: the region a point on it spans, and the page's zoom. */
export interface PictureGeometry {
  readonly geometryRevision: number;
  /**
   * The capture region's revision, for a page whose engine captures a region of it. The region
   * moves without a geometry change (a window resize, a mount, unmount or park), so a picture of
   * another region names another spot.
   */
  readonly captureRevision?: number | undefined;
  /** CSS pixels: the engine's capture region where it has one, else the page's viewport. */
  readonly width: number;
  readonly height: number;
  readonly pageScale: number;
}

/** A point a person aimed at a picture of a page. */
export interface AimedPoint {
  /** Normalised to the picture: 0 to 1 across its width and its height. */
  readonly x: number;
  readonly y: number;
  /** The geometry the picture was drawn at, when the viewer knows it. */
  readonly geometryRevision?: number | undefined;
  /** The capture region the picture was drawn from, when it was of one. */
  readonly captureRevision?: number | undefined;
}

/**
 * The page's picture geometry as the ledger and engine hold it now. Nothing has to be capturing
 * the page: a point maps through its current layout, not through a picture in flight. Null while
 * the page has no laid-out size, and while an engine that captures a region of the page has none
 * set: the region is moving, so no picture shows where a point lands.
 */
export function readPictureGeometry(
  ledger: SurfaceLedger,
  surfaceId: BrowserSurfaceId,
): PictureGeometry | null {
  const binding = ledger.binding(surfaceId);
  if (!binding) return null;
  const port = binding.page.capture;
  const capture = port?.read() ?? null;
  if (port && !capture) return null;
  const region = capture ?? ledger.viewportOf(surfaceId);
  if (!region) return null;
  const scale = binding.page.media?.readPageScale?.() ?? ledger.pageScaleOf(surfaceId);
  return {
    geometryRevision: binding.surface.geometryRevision ?? 0,
    ...(capture ? { captureRevision: capture.revision } : {}),
    width: region.width,
    height: region.height,
    pageScale: Number.isFinite(scale) && scale > 0 ? scale : 1,
  };
}

/**
 * Where a point aimed at a picture lands on the page, in CSS pixels, or null when the picture is
 * of an earlier geometry or of another capture region: there it names another spot.
 */
export function resolvePicturePoint(
  geometry: PictureGeometry,
  point: AimedPoint,
): { readonly x: number; readonly y: number } | null {
  if (point.geometryRevision !== undefined && point.geometryRevision !== geometry.geometryRevision)
    return null;
  if (geometry.captureRevision !== undefined && point.captureRevision !== geometry.captureRevision)
    return null;
  return {
    x: (point.x * geometry.width) / geometry.pageScale,
    y: (point.y * geometry.height) / geometry.pageScale,
  };
}
