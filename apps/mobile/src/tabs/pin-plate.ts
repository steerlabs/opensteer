import { space } from "../theme.js";

/**
 * The measures of the pins' glass: on Tabs, and where holding the Tabs button raises them. Pins
 * stand six across on every device, so each keeps its place on all of them.
 */
export const pinsAcross = 6;

const gap = space[4];
const padding = space[6];
/** A tile on any phone but the narrowest, where six of the smallest still fit. */
const mostTile = 48;
const leastTile = 40;

export interface PinPlate {
  readonly columns: number;
  /** One tile's side. */
  readonly tile: number;
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Box extends Point {
  readonly width: number;
  readonly height: number;
}

/** The glass around `count` tiles, in `room` points across. */
export function pinPlate(count: number, room: number): PinPlate {
  const fits = Math.floor((room - 2 * padding - (pinsAcross - 1) * gap) / pinsAcross);
  const tile = Math.max(leastTile, Math.min(mostTile, fits));
  const columns = Math.max(1, Math.min(count, pinsAcross));
  const rows = Math.max(1, Math.ceil(count / pinsAcross));
  return {
    columns,
    height: 2 * padding + rows * tile + (rows - 1) * gap,
    tile,
    width: 2 * padding + columns * tile + (columns - 1) * gap,
  };
}

/** Where tile `index` stands on its glass, from the edge reading starts at. */
export function pinTilePlace(plate: PinPlate, index: number) {
  const pitch = plate.tile + gap;
  return {
    start: padding + (index % plate.columns) * pitch,
    top: padding + Math.floor(index / plate.columns) * pitch,
  };
}

/** How far past the glass a finger still means the tile beside it. */
const reach = space[8];

/** The tile under a finger at `x`, `y` on the glass, measured from its top left; -1 for none. */
export function pinTileAt(
  plate: PinPlate,
  count: number,
  x: number,
  y: number,
  rtl: boolean,
): number {
  "worklet";
  if (x < -reach || x > plate.width + reach || y < -reach || y > plate.height + reach) return -1;
  const pitch = plate.tile + gap;
  const rows = Math.ceil(count / plate.columns);
  const at = (along: number, last: number) =>
    Math.max(0, Math.min(last, Math.floor((along - padding + gap / 2) / pitch)));
  const across = at(x, plate.columns - 1);
  const index = at(y, rows - 1) * plate.columns + (rtl ? plate.columns - 1 - across : across);
  return index < count ? index : -1;
}

/** From the button to the glass: past `reach`, so a finger still on the button means no tile. */
const lift = space[12];

/**
 * Where the raised glass stands: over the button that was held, or under one at the top of the
 * screen, and beside one in the bar at the screen's side. It keeps `edge` from the pane's own
 * sides and lines up with the button, so the slide to a tile is as short as it can be.
 */
export function pinPlatePlace(input: {
  readonly anchor: Box;
  readonly beside: boolean;
  readonly edge: { readonly left: number; readonly right: number; readonly top: number };
  readonly pane: { readonly width: number; readonly height: number };
  readonly plate: Pick<PinPlate, "width" | "height">;
}): Point & { readonly from: "above" | "below" | "beside" } {
  const { anchor, edge, pane, plate } = input;
  const onRight = anchor.x + anchor.width / 2 > pane.width / 2;
  if (input.beside)
    return {
      from: "beside",
      x: onRight ? anchor.x - lift - plate.width : anchor.x + anchor.width + lift,
      y: Math.max(edge.top, anchor.y + anchor.height - plate.height),
    };
  const x = onRight ? anchor.x + anchor.width - plate.width : anchor.x;
  const below = anchor.y + anchor.height / 2 < pane.height / 2;
  return {
    from: below ? "below" : "above",
    x: Math.max(edge.left, Math.min(x, pane.width - edge.right - plate.width)),
    y: below ? anchor.y + anchor.height + lift : anchor.y - lift - plate.height,
  };
}
