import { describe, expect, it } from "vitest";
import { extensionPopupContentBounds } from "./popup-geometry.js";

const input = {
  parentContent: { x: 100, y: 120, width: 900, height: 700 },
  workArea: { x: 0, y: 24, width: 1280, height: 900 },
  anchor: { x: 700, y: 10, width: 32, height: 32 },
  preferred: { width: 323, height: 251 },
  frame: { left: 4, top: 30, width: 8, height: 34 },
};

describe("extension popup content bounds", () => {
  it("aligns the outer right edge and keeps the title bar below the button", () => {
    expect(extensionPopupContentBounds(input)).toEqual({ x: 505, y: 197, width: 323, height: 251 });
  });

  it.each([1, 1.25, 1.5, 2])("keeps the same target at %dx display scale", (scale) => {
    const dip = (value: number) => Math.round(value * scale) / scale;
    const anchor = { ...input.anchor, x: dip(699.5), y: dip(9.5) };
    const preferred = { width: dip(322.5), height: dip(250.5) };
    const target = extensionPopupContentBounds({ ...input, anchor, preferred });
    expect(target.x + target.width + 4).toBe(Math.round(132 + anchor.x));
    expect(target.y - 30).toBe(Math.round(152 + anchor.y) + 5);
    expect(target.width).toBe(Math.ceil(preferred.width));
    expect(target.height).toBe(Math.ceil(preferred.height));
    expect(extensionPopupContentBounds({ ...input, anchor, preferred: target })).toEqual(target);
  });

  it("clamps oversized content and its frame on a negative-coordinate display", () => {
    expect(
      extensionPopupContentBounds({
        ...input,
        parentContent: { x: -900, y: -130, width: 900, height: 500 },
        workArea: { x: -1280, y: -900, width: 1280, height: 860 },
        anchor: { x: 899, y: 0, width: 30, height: 30 },
        preferred: { width: 1200, height: 800 },
      }),
    ).toEqual({ x: -804, y: -644, width: 800, height: 600 });
  });

  it("fits the work area even for a tiny parent above its left edge", () => {
    expect(
      extensionPopupContentBounds({
        ...input,
        parentContent: { x: -5, y: -50, width: 8, height: 8 },
        anchor: { x: 0, y: 0, width: 8, height: 8 },
        workArea: { x: 10, y: 20, width: 240, height: 180 },
      }),
    ).toEqual({ x: 14, y: 50, width: 232, height: 146 });
  });

  it("enforces the minimum content size when space allows", () => {
    expect(
      extensionPopupContentBounds({ ...input, preferred: { width: 0, height: 1 } }),
    ).toMatchObject({ width: 25, height: 25 });
  });
});
