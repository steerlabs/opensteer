import { describe, expect, it, vi } from "vitest";
import { space, touchTarget } from "../theme.js";
import { countFace, toolbarRoom } from "./toolbar-model.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: () => undefined } }));

/** The capsule's width in a bar `width` wide beside `controls` round controls. */
function capsule(width: number, controls: number): number {
  return width - 2 * space[12] - controls * (touchTarget + space[8]);
}

describe("a toolbar's room", () => {
  it("keeps the way out, Ask, Tabs and More beside a readable capsule on an ordinary phone", () => {
    expect(402).toBeGreaterThanOrEqual(toolbarRoom(4));
    expect(capsule(402, 4)).toBe(170);
  });

  it("moves a control into More on the narrowest phone, and the capsule is still readable", () => {
    expect(320).toBeLessThan(toolbarRoom(4));
    expect(320).toBeGreaterThanOrEqual(toolbarRoom(3));
    expect(capsule(320, 3)).toBeGreaterThanOrEqual(3 * touchTarget);
  });

  it("never asks for a capsule narrower than a site's own name", () => {
    for (const controls of [2, 3, 4, 5])
      expect(capsule(toolbarRoom(controls), controls)).toBe(3 * touchTarget);
  });
});

describe("a control's count", () => {
  it("is drawn and said from the one number", () => {
    expect(countFace(16)).toEqual({ drawn: "16", said: "16" });
    expect(countFace(0)).toEqual({ drawn: "0", said: "0" });
  });

  it("says what its sign for many stands for", () => {
    expect(countFace(100)).toEqual({ drawn: "∞", said: "more than 99" });
  });
});
