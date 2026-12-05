import type { BrowserFrameView } from "@opensteer/client/host";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { browserPictureFence, mobileBrowserPoint } from "./browser-frame.js";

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
    const input = { frame: frame(), width: 400, height: 600, x: 200, y: 300 };
    expect(mobileBrowserPoint(input)).toEqual({
      geometryRevision: 3,
      modifiers: [],
      x: 0.5,
      y: 0.5,
      viewportWidth: 800,
      viewportHeight: 600,
      surfaceId: "surface-a",
    });
    expect(mobileBrowserPoint({ ...input, y: 10 })).toBeNull();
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
