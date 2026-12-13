import { describe, expect, it } from "vitest";
import { omniboxAccessibilityLabel, omniboxPlaceholder } from "./omnibox-placeholder.js";

describe("omniboxPlaceholder", () => {
  it("steps down through every browsing rung as text room shrinks", () => {
    expect(omniboxPlaceholder(260, 1, true)).toBe("Search tabs or enter website");
    expect(omniboxPlaceholder(171, 1, true)).toBe("Search tabs or web");
    expect(omniboxPlaceholder(153, 1, true)).toBe("Search tabs or web");
    expect(omniboxPlaceholder(98, 1, true)).toBe("Search tabs");
    expect(omniboxPlaceholder(60, 1, true)).toBe("Search");
    expect(omniboxPlaceholder(0, 1, true)).toBe("Search");
  });

  it("steps down through every apps-only rung when browsing is unavailable", () => {
    expect(omniboxPlaceholder(200, 1, false)).toBe("Search tabs and apps");
    expect(omniboxPlaceholder(100, 1, false)).toBe("Search tabs");
    expect(omniboxPlaceholder(60, 1, false)).toBe("Search");
  });

  it("caps font scaling at controlFontScaleLimit (1.6)", () => {
    expect(omniboxPlaceholder(300, 1.6, true)).toBe(omniboxPlaceholder(300, 3.571, true));
    // At 1.6× scale, 320pt resting room (98pt) falls back to "Search".
    expect(omniboxPlaceholder(98, 3.571, true)).toBe("Search");
    // On a wide pane at 1.6× scale (348pt), "Search tabs or web" (18 * 8.4 * 1.6 = 241.9pt) fits.
    expect(omniboxPlaceholder(348, 3.571, true)).toBe("Search tabs or web");
  });

  it("returns the matching accessibility label for browsing vs apps-only", () => {
    expect(omniboxAccessibilityLabel(true)).toBe("Search tabs, websites and apps");
    expect(omniboxAccessibilityLabel(false)).toBe("Search tabs and apps");
  });
});
