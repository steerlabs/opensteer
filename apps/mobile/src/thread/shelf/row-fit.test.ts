import { describe, expect, it, vi } from "vitest";
import type { RowPiece } from "./row-fit.js";

vi.mock("react-native", async () => ({
  ...(await import("../../../test-support/yoga-frames.js")).layoutReactNative,
}));

const { shelf } = await import("../../theme.js");
const { fitRow } = await import("./row-fit.js");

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
