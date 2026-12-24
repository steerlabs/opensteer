import { describe, expect, it, vi } from "vitest";
import type { RowPiece } from "./row-fit.js";

vi.mock("react-native", async () => ({
  ...(await import("../../../test-support/yoga-frames.js")).layoutReactNative,
}));

const { shelf } = await import("../../theme.js");
const { fitRow, revealAt } = await import("./row-fit.js");

const card = (width: number): RowPiece => ({ gives: true, width });
const photo: RowPiece = { gives: false, width: shelf.tile };

/** How much of each piece shows at the row's start. */
function shown(pieces: readonly RowPiece[], room: number): number[] {
  const fit = fitRow(pieces, room);
  let start: number = shelf.inset;
  return pieces.map((piece, index) => {
    const width = fit?.widths[index] ?? piece.width;
    const seen = Math.max(0, Math.min(width, room - start));
    start += width + (fit?.gap ?? shelf.gap);
    return seen;
  });
}

describe("the row's start", () => {
  it("leaves a row that ends inside the bar, or is cut by its edge, as it is", () => {
    expect(fitRow([], 293)).toBeNull();
    expect(fitRow([card(170), photo], 293)).toBeNull();
    expect(fitRow([card(170), card(205)], 293)).toBeNull();
    expect(fitRow([card(216)], 200)).toBeNull();
  });

  // Every bar a phone or a pane gives it, and rows that end a piece anywhere against its edge.
  it("always lets a piece be seen cut by the edge while the row goes on", () => {
    for (let room = 250; room <= 420; room += 1)
      for (let width = shelf.cardMinWidth + 40; width <= shelf.cardMaxWidth; width += 4)
        for (const row of [
          [card(width), card(width), card(width), card(width)],
          [card(width), photo, photo, photo, photo, photo, photo],
          Array<RowPiece>(10).fill(photo),
        ]) {
          const seen = shown(row, room);
          const widths = fitRow(row, room)?.widths ?? row.map((piece) => piece.width);
          const cut = seen.findIndex((part, index) => part < widths[index]!);
          expect(cut, `${room} ${width}`).toBeGreaterThan(0);
          expect(seen[cut], `${room} ${width}`).toBeGreaterThanOrEqual(8);
        }
  });
});

describe("a piece added to the row", () => {
  const laid = (pieces: readonly RowPiece[]) => {
    let x: number = shelf.inset;
    return pieces.map(({ width }) => {
      const frame = { width, x };
      x += width + shelf.gap;
      return frame;
    });
  };

  it("comes into view, and the row goes no further than it has to", () => {
    const row = laid([card(170), card(170), card(170)]);
    expect(revealAt(row, 0, 0, 293)).toBe(0);
    // The last one ends the row at the bar's edge.
    const end = row[2]!.x + 170 + shelf.inset - 293;
    expect(revealAt(row, 2, 0, 293)).toBe(end);
    expect(revealAt(row, 2, end, 293)).toBe(end);
    // One out of sight at the start.
    expect(revealAt(row, 0, end, 293)).toBe(0);
    expect(revealAt(laid([photo]), 0, 0, 293)).toBe(0);
  });

  // The Duo's cover: a second tab goes before the photo and the file, which it pushed out of sight.
  it("leaves the piece after it cut by the edge, whatever the row and the bar", () => {
    for (let room = 250; room <= 420; room += 1)
      for (let width = shelf.cardMinWidth; width <= shelf.cardMaxWidth; width += 4) {
        const row = laid([card(width), card(width), photo, card(width), card(width)]);
        for (const [index, piece] of row.entries()) {
          const at = revealAt(row, index, 0, room);
          expect(piece.x + piece.width).toBeLessThanOrEqual(at + room);
          if (index === row.length - 1) continue;
          const cut = row.find((other) => other.x + other.width > at + room + 6)!;
          expect(at + room - cut.x).toBeGreaterThanOrEqual(20);
        }
      }
  });
});
