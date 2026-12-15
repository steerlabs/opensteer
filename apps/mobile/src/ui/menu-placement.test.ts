import { describe, expect, it } from "vitest";
import {
  deriveMenuHorizontalPlacement,
  deriveMenuVerticalPlacement,
  deriveOverlayKeyboardInset,
} from "./menu-placement.js";

describe("deriveMenuHorizontalPlacement", () => {
  const base = { overlayWidth: 400, desiredWidth: 240, margin: 12 };

  it("aligns to the anchor's start on the left half of the screen", () => {
    expect(deriveMenuHorizontalPlacement({ ...base, anchorX: 20, anchorWidth: 48 })).toEqual({
      left: 20,
      width: 240,
    });
  });

  it("aligns to the anchor's end on the right half", () => {
    expect(deriveMenuHorizontalPlacement({ ...base, anchorX: 340, anchorWidth: 48 })).toEqual({
      left: 148,
      width: 240,
    });
  });

  it("keeps clear of both edges", () => {
    expect(deriveMenuHorizontalPlacement({ ...base, anchorX: 0, anchorWidth: 48 }).left).toBe(12);
    expect(deriveMenuHorizontalPlacement({ ...base, anchorX: 380, anchorWidth: 20 }).left).toBe(
      148,
    );
  });

  it("narrows to the screen on a narrow window", () => {
    expect(
      deriveMenuHorizontalPlacement({ ...base, overlayWidth: 200, anchorX: 10, anchorWidth: 40 }),
    ).toEqual({ left: 12, width: 176 });
  });
});

describe("deriveMenuVerticalPlacement", () => {
  const base = { overlayHeight: 800, keyboardInset: 0, gap: 6, margin: 12, minHeight: 110 };

  it("opens below an anchor near the top", () => {
    expect(deriveMenuVerticalPlacement({ ...base, anchorY: 100, anchorHeight: 48 })).toEqual({
      maxHeight: 480,
      top: 154,
    });
  });

  it("opens above an anchor near the bottom", () => {
    expect(deriveMenuVerticalPlacement({ ...base, anchorY: 700, anchorHeight: 48 })).toEqual({
      maxHeight: 480,
      bottom: 106,
    });
  });

  it("stays above the keyboard", () => {
    const placement = deriveMenuVerticalPlacement({
      ...base,
      keyboardInset: 320,
      anchorY: 420,
      anchorHeight: 48,
    });
    expect(placement).toEqual({ maxHeight: 402, bottom: 386 });
  });

  it("stays below the status bar when topMargin accounts for the safe area", () => {
    const placement = deriveMenuVerticalPlacement({
      ...base,
      keyboardInset: 320,
      anchorY: 420,
      anchorHeight: 48,
      topMargin: 48,
    });
    expect(placement).toEqual({ maxHeight: 366, bottom: 386 });
  });

  it("overlaps an anchor too tall for a menu on either side", () => {
    const placement = deriveMenuVerticalPlacement({ ...base, anchorY: 20, anchorHeight: 760 });
    expect(placement).toEqual({ maxHeight: 480, top: 20 });
  });

  it("opens below an anchor scrolled under the status bar from the status bar's clearance", () => {
    const placement = deriveMenuVerticalPlacement({
      ...base,
      anchorY: -60,
      anchorHeight: 48,
      topMargin: 48,
    });
    // Its top edge never rises over the status bar; its height is what is left under it.
    expect(placement).toEqual({ maxHeight: 480, top: 48 });
  });

  it("measures the room below from where the menu stands, not from the anchor", () => {
    const placement = deriveMenuVerticalPlacement({
      ...base,
      overlayHeight: 400,
      anchorY: -60,
      anchorHeight: 48,
      topMargin: 48,
    });
    expect(placement).toEqual({ maxHeight: 400 - 12 - 48, top: 48 });
  });

  it("opens from the keyboard's top, never over it, for an anchor the keyboard covers", () => {
    const placement = deriveMenuVerticalPlacement({
      ...base,
      keyboardInset: 320,
      anchorY: 600,
      anchorHeight: 48,
    });
    expect(placement).toEqual({ maxHeight: 456, bottom: 332 });
    if (!("bottom" in placement)) throw new Error("expected to open upward");
    expect(placement.bottom).toBeGreaterThanOrEqual(320 + base.margin);
  });

  it("keeps an anchor just above the keyboard's menu clear of it", () => {
    const placement = deriveMenuVerticalPlacement({
      ...base,
      keyboardInset: 320,
      anchorY: 470,
      anchorHeight: 48,
    });
    if (!("bottom" in placement)) throw new Error("expected to open upward");
    expect(placement.bottom).toBeGreaterThanOrEqual(320 + base.margin);
    expect(base.overlayHeight - placement.bottom - placement.maxHeight).toBeGreaterThanOrEqual(12);
  });

  it("never sizes a menu below zero in a window shorter than its margins", () => {
    const placement = deriveMenuVerticalPlacement({
      ...base,
      overlayHeight: 80,
      keyboardInset: 60,
      anchorY: 10,
      anchorHeight: 20,
      topMargin: 48,
    });
    expect(placement).toEqual({ maxHeight: 0, top: 48 });
  });

  it("keeps every placement inside the band between the margins", () => {
    for (const keyboardInset of [0, 320]) {
      for (let anchorY = -100; anchorY <= 900; anchorY += 25) {
        const placement = deriveMenuVerticalPlacement({
          ...base,
          keyboardInset,
          anchorY,
          anchorHeight: 48,
          topMargin: 48,
        });
        const top =
          "top" in placement
            ? placement.top
            : base.overlayHeight - placement.bottom - placement.maxHeight;
        expect(placement.maxHeight).toBeGreaterThanOrEqual(0);
        expect(top).toBeGreaterThanOrEqual(48);
        expect(top + placement.maxHeight).toBeLessThanOrEqual(
          base.overlayHeight - keyboardInset - base.margin,
        );
      }
    }
  });
});

describe("deriveOverlayKeyboardInset", () => {
  it("returns the covered strip for an edge-to-edge full-screen overlay", () => {
    expect(
      deriveOverlayKeyboardInset({
        keyboardHeight: 320,
        keyboardScreenY: 480,
        overlayHeight: 800,
        overlayY: 0,
        windowHeight: 800,
      }),
    ).toBe(320);

    // Edge-to-edge with a 24dp navigation bar included beneath the IME (`screenY = 915 - 344 = 571`).
    expect(
      deriveOverlayKeyboardInset({
        keyboardHeight: 320,
        keyboardScreenY: 571,
        overlayHeight: 915,
        overlayY: 0,
        windowHeight: 915,
      }),
    ).toBe(344);
  });

  it("does not double-subtract keyboard height inside an ADJUST_RESIZE modal overlay", () => {
    // 640dp screen resized to 320dp above a 320dp keyboard: overlay stops at the keyboard top.
    const inset = deriveOverlayKeyboardInset({
      keyboardHeight: 320,
      keyboardScreenY: 320,
      overlayHeight: 320,
      overlayY: 0,
      windowHeight: 640,
    });
    expect(inset).toBe(0);
    const placement = deriveMenuVerticalPlacement({
      anchorY: 260,
      anchorHeight: 48,
      overlayHeight: 320,
      keyboardInset: inset,
      gap: 6,
      margin: 12,
      minHeight: 110,
    });
    expect(placement).toEqual({ maxHeight: 242, bottom: 66 });

    // Resized modal starting below a 36dp status bar (overlay height 284dp < screenY 320dp).
    expect(
      deriveOverlayKeyboardInset({
        keyboardHeight: 320,
        keyboardScreenY: 320,
        overlayHeight: 284,
        overlayY: 0,
        windowHeight: 640,
      }),
    ).toBe(0);
  });

  it("handles partial overlap, fallback without screenY, and hidden keyboard", () => {
    expect(
      deriveOverlayKeyboardInset({
        keyboardHeight: 320,
        keyboardScreenY: 480,
        overlayHeight: 600,
        overlayY: 0,
        windowHeight: 800,
      }),
    ).toBe(120);
    expect(
      deriveOverlayKeyboardInset({
        keyboardHeight: 320,
        overlayHeight: 320,
        overlayY: 0,
        windowHeight: 640,
      }),
    ).toBe(0);
    expect(
      deriveOverlayKeyboardInset({
        keyboardHeight: 320,
        overlayHeight: 800,
        overlayY: 0,
        windowHeight: 800,
      }),
    ).toBe(320);
    expect(
      deriveOverlayKeyboardInset({
        keyboardHeight: 0,
        keyboardScreenY: 800,
        overlayHeight: 800,
        overlayY: 0,
        windowHeight: 800,
      }),
    ).toBe(0);
  });
});
