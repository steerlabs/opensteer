import { describe, expect, it, vi } from "vitest";
vi.mock("react-native", () => ({ Platform: { OS: "ios", Version: "26" } }));

import { layoutPanes } from "../../test-support/layout-phones.js";
import { deriveLayout } from "../layout.js";
import { estimatedCancelWidth, tabsBarFit, tabsFocusedFieldChrome } from "./tabs-bar-fit.js";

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
      it(`computes valid fit and collapse threshold on ${pane.name} at fontScale ${fontScale}`, () => {
        const cancelRoom = estimatedCancelWidth(fontScale) + gap;
        const fit = tabsBarFit({
          browsing: true,
          cancelRoom,
          fieldWidth: null,
          fontScale,
          gap,
          plusWidth,
          restReserve,
          rowWidth,
        });

        // Only the 320pt compact phone at large text collapses `+` to keep 7 chars of room
        // alongside the editing clear button.
        const shouldCollapse = pane.window.width <= 320 && fontScale > 1.3;
        expect(fit.collapsePlus).toBe(shouldCollapse);

        // Focused field ALWAYS keeps at least 7 characters of room even with clear button chrome.
        const focusedField =
          rowWidth - (fit.collapsePlus ? 0 : plusWidth + gap) - cancelRoom - tabsFocusedFieldChrome;
        const scale = Math.min(fontScale, 1.6);
        expect(focusedField).toBeGreaterThanOrEqual(7 * 15 * 0.56 * scale);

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
        cancelRoom: estimatedCancelWidth(1) + gap,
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
