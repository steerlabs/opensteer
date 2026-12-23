import { describe, expect, it, vi } from "vitest";
vi.mock("react-native", () => ({ Platform: { OS: "ios", Version: "26" } }));

import { layoutPanes } from "../../test-support/layout-phones.js";
import { deriveLayout } from "../layout.js";
import { tabsBarFit } from "./tabs-bar-fit.js";

const plusWidth = 48.67;
const dockReserve = 100.67;
const gap = 8;

describe("tabsBarFit across layoutPanes × text sizes", () => {
  for (const pane of layoutPanes) {
    const verticalBar = pane.insets.left !== pane.insets.right;
    const usableWidth = Math.max(0, pane.window.width - pane.insets.left - pane.insets.right);
    const { readingWidth } = deriveLayout(pane.window.width, pane.window.height, {
      insets: pane.insets,
    });
    const columnWidth = readingWidth === null ? usableWidth : Math.min(usableWidth, readingWidth);
    const rowWidth = columnWidth - 16;
    const restReserve = verticalBar ? 0 : dockReserve;

    for (const fontScale of [1, 1.4, 3.571]) {
      it(`keeps the whole placeholder in the field on ${pane.name} at fontScale ${fontScale}`, () => {
        const fit = tabsBarFit({
          browsing: true,
          fieldWidth: null,
          fontScale,
          gap,
          plusWidth,
          restReserve,
          rowWidth,
        });

        const scale = Math.min(fontScale, 1.6);
        // Placeholder fits inside the resting text room (or falls back to "Search").
        expect(fit.placeholder.length).toBeGreaterThan(0);
        if (fit.placeholder !== "Search") {
          expect(fit.placeholder.length * 15 * 0.56 * scale).toBeLessThanOrEqual(fit.textRoom);
        }
      });
    }
  }

  it("matches the spec placeholder ladder at 1× across canonical widths", () => {
    const atWidth = (rowWidth: number, restReserve: number) =>
      tabsBarFit({
        browsing: true,
        fieldWidth: null,
        fontScale: 1,
        gap,
        plusWidth,
        restReserve,
        rowWidth,
      });

    expect(atWidth(304, dockReserve).placeholder).toBe("Search tabs");
    expect(atWidth(359, dockReserve).placeholder).toBe("Search tabs or web");
    expect(atWidth(377, dockReserve).placeholder).toBe("Search tabs or web");
    expect(atWidth(366, 0).placeholder).toBe("Search tabs or enter website");
    expect(atWidth(544, dockReserve).placeholder).toBe("Search tabs or enter website");
  });
});
