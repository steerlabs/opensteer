import { BrowserSurfaceIdSchema } from "@opensteer/protocol/browser";
import { describe, expect, it } from "vitest";
import { readPictureGeometry, resolvePicturePoint } from "./pointer.js";
import type { SurfaceLedger } from "./surface-ledger.js";

const surfaceId = BrowserSurfaceIdSchema.parse("surface_pointer");

function ledgerOf(options: {
  readonly geometryRevision?: number;
  readonly viewport?: { readonly width: number; readonly height: number } | null;
  readonly capture?: { readonly width: number; readonly height: number } | null;
  readonly enginePageScale?: number;
  readonly ledgerPageScale?: number;
  readonly bound?: boolean;
}): SurfaceLedger {
  const page = {
    ...(options.capture !== undefined
      ? {
          capture: {
            read: () =>
              options.capture ? { ...options.capture, rasterScale: 2, revision: 9 } : null,
            subscribe: () => () => undefined,
          },
        }
      : {}),
    ...(options.enginePageScale !== undefined
      ? { media: { start: () => Promise.reject(), readPageScale: () => options.enginePageScale! } }
      : {}),
  };
  return {
    binding: (id: string) =>
      options.bound === false || id !== surfaceId
        ? null
        : { page, surface: { id, geometryRevision: options.geometryRevision ?? 3 } },
    viewportOf: () =>
      options.viewport === undefined ? { width: 1_280, height: 720 } : options.viewport,
    pageScaleOf: () => options.ledgerPageScale ?? 1,
  } as unknown as SurfaceLedger;
}

describe("picture points", () => {
  it("maps through the page's viewport with nothing capturing it", () => {
    const geometry = readPictureGeometry(ledgerOf({}), surfaceId);
    expect(geometry).toEqual({ geometryRevision: 3, width: 1_280, height: 720, pageScale: 1 });
    expect(resolvePicturePoint(geometry!, { x: 0.5, y: 0.25 })).toEqual({ x: 640, y: 180 });
    expect(resolvePicturePoint(geometry!, { x: 1, y: 1, geometryRevision: 3 })).toEqual({
      x: 1_280,
      y: 720,
    });
  });

  it("spans the engine's capture region, for a picture of that region", () => {
    const cropped = readPictureGeometry(
      ledgerOf({ capture: { width: 800, height: 600 } }),
      surfaceId,
    );
    expect(cropped?.captureRevision).toBe(9);
    expect(resolvePicturePoint(cropped!, { x: 0.5, y: 0.5, captureRevision: 9 })).toEqual({
      x: 400,
      y: 300,
    });
  });

  it("refuses a picture of another capture region, or none, while the engine captures one", () => {
    const cropped = readPictureGeometry(
      ledgerOf({ capture: { width: 800, height: 600 } }),
      surfaceId,
    )!;
    // A resize, mount or park moves the region without a geometry change.
    expect(
      resolvePicturePoint(cropped, { x: 0.5, y: 0.5, geometryRevision: 3, captureRevision: 8 }),
    ).toBeNull();
    expect(resolvePicturePoint(cropped, { x: 0.5, y: 0.5, geometryRevision: 3 })).toBeNull();
  });

  it("has no geometry while the engine's capture region is moving", () => {
    // Never the layout viewport instead: the picture shows the region, not the viewport.
    expect(readPictureGeometry(ledgerOf({ capture: null }), surfaceId)).toBeNull();
  });

  it("takes the point through the page's zoom, the engine's reading first", () => {
    const recorded = readPictureGeometry(ledgerOf({ ledgerPageScale: 2 }), surfaceId);
    expect(resolvePicturePoint(recorded!, { x: 0.5, y: 0.5 })).toEqual({ x: 320, y: 180 });
    const engine = readPictureGeometry(
      ledgerOf({ ledgerPageScale: 2, enginePageScale: 4 }),
      surfaceId,
    );
    expect(resolvePicturePoint(engine!, { x: 0.5, y: 0.5 })).toEqual({ x: 160, y: 90 });
    const nonsense = readPictureGeometry(ledgerOf({ enginePageScale: Number.NaN }), surfaceId);
    expect(nonsense?.pageScale).toBe(1);
  });

  it("refuses only a picture of another geometry revision", () => {
    const geometry = readPictureGeometry(ledgerOf({ geometryRevision: 7 }), surfaceId)!;
    expect(resolvePicturePoint(geometry, { x: 0.5, y: 0.5, geometryRevision: 6 })).toBeNull();
    expect(resolvePicturePoint(geometry, { x: 0.5, y: 0.5, geometryRevision: 8 })).toBeNull();
    expect(resolvePicturePoint(geometry, { x: 0.5, y: 0.5, geometryRevision: 7 })).toEqual({
      x: 640,
      y: 360,
    });
  });

  it("has no geometry for a page that is gone or not yet laid out", () => {
    expect(readPictureGeometry(ledgerOf({ bound: false }), surfaceId)).toBeNull();
    expect(readPictureGeometry(ledgerOf({ viewport: null }), surfaceId)).toBeNull();
  });
});
