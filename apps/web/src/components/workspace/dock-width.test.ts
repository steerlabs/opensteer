import { describe, expect, it } from "vitest";
import { dockRoom, dockWidthIn, dockWidthRange, readDockWidth, sheetFloor } from "./dock-width.js";

const gutters = { left: 6, right: 6 };

describe("the dock's room", () => {
  it("leaves the place its floor and splits evenly about the seam", () => {
    const room = dockRoom(1132, gutters);
    expect(room.max).toBe(1132 - sheetFloor - 12);
    // The seam lies over the gutter right of the sheet: its middle is the room's middle.
    expect(room.half).toBe(563);
    const seamMiddle = 1132 - room.half - gutters.right / 2;
    expect(Math.abs(seamMiddle - 1132 / 2)).toBeLessThanOrEqual(0.5);
  });

  it("never offers less than the dock's least", () => {
    const room = dockRoom(560, gutters);
    expect(room.max).toBe(dockWidthRange.min);
    expect(room.half).toBe(dockWidthRange.min);
  });

  it("shows pixels kept within the room, and an even split as the room changes", () => {
    const wide = dockRoom(1600, gutters);
    const narrow = dockRoom(900, gutters);
    expect(dockWidthIn(720, wide)).toBe(720);
    expect(dockWidthIn(720, narrow)).toBe(narrow.max);
    expect(dockWidthIn("half", wide)).toBe(wide.half);
    expect(dockWidthIn("half", narrow)).toBe(narrow.half);
  });

  it("reads an even split, pixels at least the least, or the default", () => {
    const stored = (value: string | null) => ({ getItem: () => value });
    expect(readDockWidth(stored("half"))).toBe("half");
    expect(readDockWidth(stored("720"))).toBe(720);
    expect(readDockWidth(stored("100"))).toBe(dockWidthRange.min);
    expect(readDockWidth(stored(null))).toBe(dockWidthRange.defaultValue);
    expect(readDockWidth(stored("wide"))).toBe(dockWidthRange.defaultValue);
  });
});
