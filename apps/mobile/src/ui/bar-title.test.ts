import { describe, expect, it, vi } from "vitest";
import { barEdge, barGap, barItemWidth, barTitleRoom, barTitleWidth } from "./bar-title.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: () => undefined } }));
vi.mock("react-native-safe-area-context", () => ({}));
vi.mock("./pane.js", () => ({}));

/** Where a title `room` wide ends, after `leading` buttons, in a bar `width` wide. */
function titleEnd(width: number, leading: number, trailing: number): number {
  const start = barEdge + leading * (barItemWidth + barGap);
  return start + barTitleWidth(barTitleRoom(width, leading), trailing);
}

describe("a custom bar title's room", () => {
  it.each([
    ["the smallest phone", 320],
    ["an ordinary phone", 402],
    ["a large phone", 440],
  ])(
    "ends inside the bar's trailing edge on %s, behind Back alone or Back and the Menu",
    (_, width) => {
      for (const leading of [1, 2])
        expect(titleEnd(width, leading, 0)).toBeLessThanOrEqual(width - barEdge);
    },
  );

  it("gives a second leading button's width to that button, not to the title", () => {
    expect(barTitleRoom(402, 1) - barTitleRoom(402, 2)).toBe(barItemWidth + barGap);
  });

  it("keeps one button's place where none leads, as beside a vertical bar", () => {
    expect(barTitleRoom(402, 0)).toBe(barTitleRoom(402, 1));
  });

  it("leaves what trails it its room", () => {
    const trailing = 46;
    expect(titleEnd(402, 2, trailing)).toBeLessThanOrEqual(402 - barEdge - trailing);
  });
});
