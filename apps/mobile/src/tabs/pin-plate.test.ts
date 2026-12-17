import { pinnedTabsMax } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios", Version: "27" } }));

const { pinPlate, pinPlatePlace, pinTileAt, pinTilePlace, pinsAcross } =
  await import("./pin-plate.js");

/*
 * The pins' glass. What can go wrong:
 * - every pin a person may have does not fit two rows, or the glass is wider than the phone;
 * - a pin stands in another place than it does on the desktop, six across;
 * - the finger picks another tile than the one drawn under it, on either side of the screen, in a
 *   right-to-left language, or on the place of a pin that is not there;
 * - the finger still on the button already means a tile, so a hold let go there opens one;
 * - the glass leaves the screen, or stands over the button that raised it.
 */

const phone = { height: 844, width: 390 };
const edge = { left: 8, right: 8, top: 67 };

/** The middle of tile `index` as it is drawn, from the glass's top left. */
function middle(count: number, index: number, room: number, rtl = false) {
  const plate = pinPlate(count, room);
  const { start, top } = pinTilePlace(plate, index);
  const along = start + plate.tile / 2;
  return { plate, x: rtl ? plate.width - along : along, y: top + plate.tile / 2 };
}

describe("the pins' glass", () => {
  it("holds every pin a person may have in two rows of six, on the narrowest phone and the widest", () => {
    for (const width of [320, 375, 390, 430, 1024]) {
      const plate = pinPlate(pinnedTabsMax, width - 16);
      expect(plate.columns).toBe(pinsAcross);
      expect(plate.width).toBeLessThanOrEqual(width - 16);
      expect(plate.tile).toBeGreaterThanOrEqual(40);
      const last = pinTilePlace(plate, pinnedTabsMax - 1);
      expect(last.top + plate.tile).toBeLessThanOrEqual(plate.height);
      expect(Math.floor((pinnedTabsMax - 1) / plate.columns)).toBe(1);
    }
  });

  it("is only as wide as the pins there are", () => {
    const one = pinPlate(1, 374);
    expect(one.width).toBe(one.height);
    expect(pinPlate(3, 374).width).toBeLessThan(pinPlate(4, 374).width);
    expect(pinPlate(6, 374).width).toBe(pinPlate(7, 374).width);
    expect(pinPlate(6, 374).height).toBeLessThan(pinPlate(7, 374).height);
  });

  it("finds each tile under a finger in its middle, from either reading edge", () => {
    for (const rtl of [false, true])
      for (let count = 1; count <= pinnedTabsMax; count++)
        for (let index = 0; index < count; index++) {
          const { plate, x, y } = middle(count, index, 374, rtl);
          expect(pinTileAt(plate, count, x, y, rtl), `${count}/${index}/${rtl}`).toBe(index);
        }
  });

  it("gives nothing away from the glass or over a place with no pin", () => {
    const { plate, x, y } = middle(8, 7, 374);
    expect(pinTileAt(plate, 8, x, y, false)).toBe(7);
    expect(pinTileAt(plate, 8, x + plate.tile, y, false)).toBe(-1);
    expect(pinTileAt(plate, 8, x, plate.height + 9, false)).toBe(-1);
    expect(pinTileAt(plate, 8, -9, y, false)).toBe(-1);
    // A finger just past the edge still means the tile beside it.
    expect(pinTileAt(plate, 8, -6, y, false)).toBe(6);
  });
});

describe("where the raised glass stands", () => {
  const plate = pinPlate(6, 374);
  const inside = (place: { x: number; y: number }) => {
    expect(place.x).toBeGreaterThanOrEqual(edge.left);
    expect(place.x + plate.width).toBeLessThanOrEqual(phone.width - edge.right);
    expect(place.y).toBeGreaterThanOrEqual(0);
    expect(place.y + plate.height).toBeLessThanOrEqual(phone.height);
  };

  it("rises over a button at the foot, inside the screen, with no tile under the button", () => {
    for (const x of [8, 180, 326]) {
      const anchor = { height: 48, width: 56, x, y: 762 };
      const place = pinPlatePlace({ anchor, beside: false, edge, pane: phone, plate });
      expect(place.from).toBe("above");
      inside(place);
      for (const y of [anchor.y, anchor.y + anchor.height])
        expect(pinTileAt(plate, 6, x + 28 - place.x, y - place.y, false)).toBe(-1);
    }
  });

  it("hangs under a button at the top, and lines up with a button on the right", () => {
    const anchor = { height: 44, width: 44, x: 330, y: 62 };
    const place = pinPlatePlace({ anchor, beside: false, edge, pane: phone, plate });
    expect(place.from).toBe("below");
    expect(place.y).toBeGreaterThan(anchor.y + anchor.height);
    expect(place.x + plate.width).toBe(anchor.x + anchor.width);
    inside(place);
  });

  it("stands beside a button in the bar at the screen's side, on whichever side that is", () => {
    const pane = { height: 600, width: 844 };
    const tall = { height: 56, width: 56, y: 480 };
    const right = pinPlatePlace({ anchor: { ...tall, x: 780 }, beside: true, edge, pane, plate });
    expect(right.from).toBe("beside");
    expect(right.x + plate.width).toBeLessThan(780);
    expect(right.y + plate.height).toBe(536);
    const left = pinPlatePlace({ anchor: { ...tall, x: 8 }, beside: true, edge, pane, plate });
    expect(left.x).toBeGreaterThan(64);
  });
});
