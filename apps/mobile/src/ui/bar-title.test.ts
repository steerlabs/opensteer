import { describe, expect, it, vi } from "vitest";
import {
  barEdge,
  barGap,
  barGlassInset,
  barItemWidth,
  barTitleRoom,
  barTitleWidth,
} from "./bar-title.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: () => undefined } }));
vi.mock("react-native-safe-area-context", () => ({}));
vi.mock("./pane.js", () => ({}));
vi.mock("./bar-new-task.js", () => ({}));

/** Where a title ends in a bar `width` wide, after the bar's one leading button. */
function titleEnd(width: number, trailing: number): number {
  return barEdge + barItemWidth + barGap + barTitleWidth(barTitleRoom(width), trailing);
}

describe("a custom bar title's room", () => {
  it.each([
    ["the smallest phone", 320],
    ["an ordinary phone", 402],
    ["a large phone", 440],
  ])("ends inside the bar's trailing edge on %s, behind the Menu or Back", (_, width) => {
    expect(titleEnd(width, 0)).toBeLessThanOrEqual(width - barEdge);
  });

  it("leaves New task its room once, and has the whole row where a vertical bar holds both", () => {
    expect(barTitleRoom(402, 1) - barTitleRoom(402, 2)).toBe(barItemWidth + 2 * barGlassInset);
    expect(barTitleRoom(402, 0)).toBe(402 - 2 * barEdge);
  });

  it("leaves what trails it its room", () => {
    const trailing = 46;
    expect(titleEnd(402, trailing)).toBeLessThanOrEqual(402 - barEdge - trailing);
  });
});
