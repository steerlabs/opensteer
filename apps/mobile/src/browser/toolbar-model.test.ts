import { describe, expect, it, vi } from "vitest";
import { space, touchTarget } from "../theme.js";
import { countFace, toolbarRoom } from "./toolbar-model.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: () => undefined } }));

/** The capsule's width in a bar `width` wide beside `controls` round controls. */
function capsule(width: number, controls: number): number {
  return width - 2 * space[12] - controls * (touchTarget + space[8]);
}

describe("a toolbar's room", () => {
  it("keeps the way out, Tabs and More beside a readable capsule with its inline pill on an ordinary phone", () => {
    expect(375).toBeGreaterThanOrEqual(toolbarRoom(3));
    expect(capsule(393, 3)).toBe(213);
  });

  it("moves Tabs into More on the narrowest phone, and the capsule keeps room for the site and its pill", () => {
    expect(320).toBeLessThan(toolbarRoom(3));
    expect(320).toBeGreaterThanOrEqual(toolbarRoom(2));
    expect(capsule(320, 2)).toBeGreaterThanOrEqual(4 * touchTarget);
  });

  it("never asks for a capsule narrower than a site and its inline pill", () => {
    for (const controls of [2, 3, 4, 5])
      expect(capsule(toolbarRoom(controls), controls)).toBe(4 * touchTarget);
  });
});

describe("a control's count", () => {
  it("is drawn and said from the one number", () => {
    expect(countFace(16)).toEqual({ drawn: "16", said: "16" });
    expect(countFace(0)).toEqual({ drawn: "0", said: "0" });
  });

  it("fits three digits and always speaks the exact count", () => {
    expect(countFace(100)).toEqual({ drawn: "100", said: "100" });
    expect(countFace(999)).toEqual({ drawn: "999", said: "999" });
    expect(countFace(1000)).toEqual({ drawn: "999+", said: "1000" });
  });
});
