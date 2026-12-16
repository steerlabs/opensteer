import type { BrowserFrameView } from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  browserPictureFence,
  framePlacement,
  isBrowserPictureCropped,
  mobileBrowserPoint,
} from "./browser-frame.js";

function frame(overrides: Partial<BrowserFrameView["header"]> = {}): BrowserFrameView {
  return {
    header: {
      geometryRevision: 3,
      rasterHeight: 600,
      rasterWidth: 800,
      surfaceId: BrowserSurfaceIdSchema.parse("surface-a"),
      viewportHeight: 600,
      viewportWidth: 800,
      ...overrides,
    },
  };
}

describe("mobileBrowserPoint", () => {
  it("maps page touches through contain scaling and excludes letterboxing or missing layout", () => {
    const input = { frame: frame(), width: 400, height: 600, x: 200, y: 150 };
    expect(mobileBrowserPoint(input)).toEqual({
      geometryRevision: 3,
      modifiers: [],
      x: 0.5,
      y: 0.5,
      viewportWidth: 800,
      viewportHeight: 600,
      surfaceId: "surface-a",
    });
    expect(mobileBrowserPoint({ ...input, y: 0 })).toMatchObject({ y: 0 });
    expect(mobileBrowserPoint({ ...input, y: 310 })).toBeNull();
    expect(framePlacement(input, input.frame.header)).toMatchObject({ top: 0, height: 300 });
    expect(framePlacement(input, input.frame.header, "center")).toMatchObject({ top: 150 });
    expect(mobileBrowserPoint({ ...input, x: -1 })).toBeNull();
    expect(mobileBrowserPoint({ ...input, width: 0 })).toBeNull();
    expect(mobileBrowserPoint({ ...input, frame: null })).toBeNull();
  });

  it("maps a cropped picture and echoes the revisions of that picture", () => {
    const picture = frame({
      viewportWidth: 1600,
      viewportHeight: 1000,
      rasterWidth: 1600,
      rasterHeight: 1200,
      geometryRevision: 7,
      capture: { width: 800, height: 600, revision: 9 },
    });
    expect(mobileBrowserPoint({ frame: picture, width: 400, height: 600, x: 200, y: 300 })).toEqual(
      {
        surfaceId: "surface-a",
        viewportWidth: 1600,
        viewportHeight: 1000,
        geometryRevision: 7,
        captureRevision: 9,
        modifiers: [],
        x: 0.5,
        y: 0.5,
      },
    );
    expect(
      mobileBrowserPoint({ frame: picture, width: 400, height: 600, x: 200, y: 10 }),
    ).toBeNull();
  });
});

describe("mobile browser frame placement", () => {
  const stage = { width: 800, height: 600 };

  it("upscales an uncropped Electron frame by its viewport and keeps its input revision", () => {
    const picture = frame({
      rasterWidth: 159,
      rasterHeight: 120,
      viewportWidth: 320,
      viewportHeight: 240,
      capture: { width: 320, height: 240, revision: 9 },
    });
    expect(isBrowserPictureCropped(picture.header)).toBe(false);
    expect(framePlacement(stage, picture.header)).toMatchObject({ ...stage, left: 0, top: 0 });
    expect(mobileBrowserPoint({ frame: picture, ...stage, x: 100, y: 150 })).toMatchObject({
      x: 0.125,
      y: 0.25,
      captureRevision: 9,
    });
  });

  it("keeps a real crop at native size and rejects touches in the surrounding inset", () => {
    const picture = frame({
      rasterWidth: 159,
      rasterHeight: 120,
      viewportWidth: 640,
      viewportHeight: 480,
      capture: { width: 320, height: 240, revision: 9 },
    });
    expect(isBrowserPictureCropped(picture.header)).toBe(true);
    expect(framePlacement(stage, picture.header)).toMatchObject({
      width: 320,
      height: 240,
      left: 240,
      top: 180,
    });
    expect(mobileBrowserPoint({ frame: picture, ...stage, x: 100, y: 150 })).toBeNull();
    expect(mobileBrowserPoint({ frame: picture, ...stage, x: 320, y: 240 })).toMatchObject({
      x: 0.25,
      y: 0.25,
      captureRevision: 9,
    });
  });

  it("fits unfenced pages by their viewport and stills by their raster", () => {
    expect(
      framePlacement(stage, frame({ rasterWidth: 320, rasterHeight: 160 }).header),
    ).toMatchObject({
      ...stage,
      left: 0,
      top: 0,
    });
    expect(framePlacement(stage, { rasterWidth: 320, rasterHeight: 160 })).toMatchObject({
      width: 800,
      height: 400,
      left: 0,
      top: 100,
    });
  });
});

describe("browserPictureFence", () => {
  it("changes with any geometry a touch is aimed with, and only with that", () => {
    const fence = browserPictureFence(frame());
    expect(browserPictureFence(frame({ rasterWidth: 400 }))).toBe(fence);
    expect(browserPictureFence(frame({ geometryRevision: 4 }))).not.toBe(fence);
    expect(browserPictureFence(frame({ viewportWidth: 900 }))).not.toBe(fence);
    expect(
      browserPictureFence(frame({ capture: { width: 800, height: 600, revision: 2 } })),
    ).not.toBe(fence);
  });
});
