import { describe, expect, it } from "vitest";
import { deriveTopBand, topBarExtent, topRowRegion } from "./top-band.js";

const zero = { bottom: 0, left: 0, right: 0, top: 0 } as const;

describe("deriveTopBand", () => {
  it("places a 44pt row inside iPhone Duo's 82pt top band at the root", () => {
    const band = deriveTopBand({
      bar: { bottom: 0, left: 0, right: 122, top: 28 },
      clearance: zero,
      safe: { bottom: 20, left: 0, right: 0, top: 82 },
      width: 704,
    });
    expect(band).toEqual({
      inBand: true,
      left: 0,
      right: 122,
      rowTop: 28,
      under: 82,
    });
  });

  it("handles per-pane clearance for leading, trailing, and RTL panes", () => {
    const safe = { bottom: 20, left: 0, right: 0, top: 82 };
    // Leading side-by-side pane: status cluster is over the trailing pane, so right = 0.
    expect(
      deriveTopBand({
        bar: { bottom: 0, left: 0, right: 0, top: 28 },
        clearance: zero,
        safe,
        width: 384,
      }),
    ).toEqual({ inBand: true, left: 0, right: 0, rowTop: 28, under: 82 });

    // Trailing side-by-side pane: keeps 122pt clear of the clock/battery cluster.
    expect(
      deriveTopBand({
        bar: { bottom: 0, left: 0, right: 122, top: 28 },
        clearance: zero,
        safe,
        width: 320,
      }),
    ).toEqual({ inBand: true, left: 0, right: 122, rowTop: 28, under: 82 });

    // RTL: UIKit reports the status cluster on the physical left edge.
    expect(
      deriveTopBand({
        bar: { bottom: 0, left: 122, right: 0, top: 28 },
        clearance: zero,
        safe,
        width: 704,
      }),
    ).toEqual({ inBand: true, left: 122, right: 0, rowTop: 28, under: 82 });
  });

  it("stays out of band on standard iPhones, iPads, Duo cover, Android, and invalid readings", () => {
    // Standard iPhone: UIKit places a top bar below the 59pt safe top.
    expect(
      deriveTopBand({
        bar: { bottom: 0, left: 0, right: 0, top: 59 },
        clearance: zero,
        safe: { bottom: 34, left: 0, right: 0, top: 59 },
        width: 393,
      }),
    ).toEqual({ inBand: false, left: 0, right: 0, rowTop: 59, under: 59 });

    // iPad: top bar starts at y=24, extending past safe.top=24.
    expect(
      deriveTopBand({
        bar: { bottom: 0, left: 0, right: 0, top: 24 },
        clearance: zero,
        safe: { bottom: 20, left: 0, right: 0, top: 24 },
        width: 820,
      }),
    ).toEqual({ inBand: false, left: 0, right: 0, rowTop: 24, under: 24 });

    // Duo cover screen: vertical bar on right, top safe area 0.
    expect(
      deriveTopBand({
        bar: { bottom: 0, left: 0, right: 84, top: 0 },
        clearance: zero,
        safe: { bottom: 20, left: 0, right: 84, top: 0 },
        width: 466,
      }),
    ).toEqual({ inBand: false, left: 0, right: 84, rowTop: 0, under: 0 });

    // Android / older iOS / tests: bar === null.
    expect(
      deriveTopBand({
        bar: null,
        clearance: zero,
        safe: { bottom: 20, left: 0, right: 0, top: 82 },
        width: 704,
      }),
    ).toEqual({ inBand: false, left: 0, right: 0, rowTop: 82, under: 82 });

    // bar.top === 0 is never treated as inside a status band.
    expect(
      deriveTopBand({
        bar: { bottom: 0, left: 0, right: 0, top: 0 },
        clearance: zero,
        safe: { bottom: 0, left: 0, right: 0, top: 82 },
        width: 704,
      }).inBand,
    ).toBe(false);

    // Non-finite bar readings fall back safely.
    expect(
      deriveTopBand({
        bar: { bottom: 0, left: 0, right: Number.NaN, top: 28 },
        clearance: zero,
        safe: { bottom: 20, left: 0, right: 0, top: 82 },
        width: 704,
      }).inBand,
    ).toBe(false);
  });

  it("honours obstructions inside vs below the band and rejects rows narrower than 4 targets", () => {
    const safe = { bottom: 20, left: 0, right: 0, top: 82 };
    const bar = { bottom: 0, left: 0, right: 122, top: 28 };

    // Obstruction inside the band (e.g. camera ring reported within safe.top): stays in band.
    expect(
      deriveTopBand({
        bar,
        clearance: { ...zero, top: 64 },
        safe,
        width: 704,
      }).inBand,
    ).toBe(true);

    // Obstruction extending below the band: falls back below the obstruction.
    expect(
      deriveTopBand({
        bar,
        clearance: { ...zero, top: 100 },
        safe,
        width: 704,
      }),
    ).toEqual({ inBand: false, left: 0, right: 0, rowTop: 100, under: 100 });

    // Available width narrower than 4 touch targets (176pt): falls back out of band.
    expect(
      deriveTopBand({
        bar,
        clearance: zero,
        safe,
        width: 122 + 4 * topBarExtent - 1,
      }).inBand,
    ).toBe(false);
    expect(
      deriveTopBand({
        bar,
        clearance: zero,
        safe,
        width: 122 + 4 * topBarExtent,
      }).inBand,
    ).toBe(true);
  });
});

describe("topRowRegion", () => {
  it("returns the band height in band and inset + gaps + row out of band", () => {
    const inBand = deriveTopBand({
      bar: { bottom: 0, left: 0, right: 122, top: 28 },
      clearance: zero,
      safe: { bottom: 20, left: 0, right: 0, top: 82 },
      width: 704,
    });
    expect(topRowRegion(inBand, { above: 4, below: 8 })).toBe(82);

    const outOfBand = deriveTopBand({
      bar: null,
      clearance: zero,
      safe: { bottom: 20, left: 0, right: 0, top: 24 },
      width: 820,
    });
    expect(topRowRegion(outOfBand, { above: 4, below: 8 })).toBe(24 + 4 + 44 + 8);
  });
});
