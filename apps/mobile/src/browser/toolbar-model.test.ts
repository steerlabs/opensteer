import { describe, expect, it, vi } from "vitest";
import { keyboardFits, pageBarRoom } from "./toolbar-model.js";

vi.mock("react-native", () => ({ Platform: { OS: "ios", select: () => undefined } }));

describe("what a narrow bar keeps", () => {
  it("gives room to the address first: Forward leaves for the menu, then Reload", () => {
    for (const width of [402, 440, null])
      expect(pageBarRoom(width)).toEqual({ forward: true, reload: true });
    for (const width of [360, 375, 393])
      expect(pageBarRoom(width)).toEqual({ forward: false, reload: true });
    expect(pageBarRoom(320)).toEqual({ forward: false, reload: false });
  });

  it("keeps a Mac app's Keyboard in the bar of an ordinary phone, and in More on a small one", () => {
    const fits = (width: number | null) => keyboardFits(width, false);
    expect([390, 402, null].map(fits)).toEqual([true, true, true]);
    expect([320, 375].map(fits)).toEqual([false, false]);
  });

  it("keeps it in the bar beside iPhone Duo's rail, which holds the way out, chat and Tabs", () => {
    expect(keyboardFits(382, false)).toBe(false);
    expect(keyboardFits(382, true)).toBe(true);
  });
});
