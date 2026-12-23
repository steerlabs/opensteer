import { shelf } from "../../theme.js";

/** One piece of the row: how wide it wants to be, and whether it can be narrower. */
export interface RowPiece {
  readonly width: number;
  /** A card's words cut short; a photo keeps its square. */
  readonly gives: boolean;
}

/** How much of the next piece shows: enough to read as a piece cut off by the edge. */
const peek = 20;
/** A piece missing less than this at the edge still looks whole. */
const cut = 6;
/** Pieces closer than this read as one. */
const leastGap = 4;

/**
 * How the row's pieces stand at its start so that it never seems to end where it goes on. Where
 * the edge falls between two pieces, or just inside the next, the cards before it give up what the
 * next one needs to be seen. Photos keep their size, so among them the gaps close a little for the
 * next, or open a little until the edge cuts the last. Null where everything stands as it is.
 */
export function fitRow(
  pieces: readonly RowPiece[],
  room: number,
): { readonly gap: number; readonly widths: readonly number[] } | null {
  let start: number = shelf.inset;
  const next = pieces.findIndex((piece, index) => {
    if (index > 0 && start > room - peek) return true;
    start += piece.width + shelf.gap;
    return false;
  });
  // The row ends inside the bar, or the edge already cuts the piece before this one.
  if (next < 1 || start - shelf.gap >= room + cut) return null;
  let need = start - (room - peek);
  const widths = pieces.map(({ width }) => width);
  for (let index = next - 1; index >= 0 && need > 0; index -= 1) {
    if (!pieces[index]!.gives) continue;
    const given = Math.min(need, Math.max(0, widths[index]! - shelf.cardMinWidth));
    widths[index] = widths[index]! - given;
    need -= given;
  }
  if (need <= 0) return { gap: shelf.gap, widths };
  const closer = shelf.gap - need / next;
  if (closer >= leastGap) return { gap: closer, widths };
  const lastEnd = room - peek + need - shelf.gap;
  return { gap: shelf.gap + (room + peek - lastEnd) / Math.max(1, next - 1), widths };
}

/**
 * Where the row scrolls to for the piece at `index`, from `from`: no further than brings it into
 * view, and then until the edge cuts the piece after it, so that the row still shows it goes on.
 */
export function revealAt(
  pieces: readonly { readonly x: number; readonly width: number }[],
  index: number,
  from: number,
  room: number,
): number {
  const last = pieces.at(-1)!;
  const end = Math.max(0, last.x + last.width + shelf.inset - room);
  const piece = pieces[index]!;
  let at = Math.min(from, end);
  if (piece.x + piece.width + shelf.inset > at + room)
    at = piece.x + piece.width + shelf.inset - room;
  else if (piece.x < at) at = Math.max(0, piece.x - shelf.inset);
  // The first piece the edge does not show whole.
  const next = pieces.find(({ width, x }) => x + width > at + room + cut);
  if (next !== undefined) at = Math.max(at, next.x + peek - room);
  return Math.min(at, end);
}
