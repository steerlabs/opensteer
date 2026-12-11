import { zlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import { decodePng, faviconInk } from "./favicon-ink.js";

type Rgba = readonly [number, number, number, number];

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(12 + body.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, body.length);
  for (let index = 0; index < 4; index++) bytes[4 + index] = type.charCodeAt(index);
  bytes.set(body, 8);
  let crc = 0xffffffff;
  for (const byte of bytes.subarray(4, 8 + body.length))
    crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  view.setUint32(8 + body.length, (crc ^ 0xffffffff) >>> 0);
  return bytes;
}

/** A PNG as a browser or an image tool writes it: each row filtered, then deflated. */
function encodePng(input: {
  width: number;
  height: number;
  colorType: 0 | 2 | 3 | 4 | 6;
  /** Unfiltered samples, row after row. */
  samples: Uint8Array;
  filters?: readonly number[];
  depth?: number;
  interlace?: number;
  extra?: readonly Uint8Array[];
}): Uint8Array {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[input.colorType];
  const stride = input.width * channels;
  const rows: number[] = [];
  for (let row = 0; row < input.height; row++) {
    const filter = input.filters?.[row % input.filters.length] ?? 0;
    rows.push(filter);
    for (let column = 0; column < stride; column++) {
      const at = row * stride + column;
      const left = column >= channels ? input.samples[at - channels]! : 0;
      const up = row ? input.samples[at - stride]! : 0;
      const corner = row && column >= channels ? input.samples[at - stride - channels]! : 0;
      const estimate = left + up - corner;
      const paeth =
        Math.abs(estimate - left) <= Math.abs(estimate - up) &&
        Math.abs(estimate - left) <= Math.abs(estimate - corner)
          ? left
          : Math.abs(estimate - up) <= Math.abs(estimate - corner)
            ? up
            : corner;
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter]!;
      rows.push((input.samples[at]! - predicted) & 0xff);
    }
  }
  const header = new Uint8Array(13);
  new DataView(header.buffer).setUint32(0, input.width);
  new DataView(header.buffer).setUint32(4, input.height);
  header.set([input.depth ?? 8, input.colorType, 0, 0, input.interlace ?? 0], 8);
  const compressed = zlibSync(Uint8Array.from(rows));
  const half = Math.ceil(compressed.length / 2);
  return concat([
    Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    ...(input.extra ?? []),
    // Split, as encoders do for larger images: the reader joins every IDAT.
    chunk("IDAT", compressed.subarray(0, half)),
    chunk("IDAT", compressed.subarray(half)),
    chunk("IEND", new Uint8Array()),
  ]);
}

/** A 32×32 RGBA icon: `paint` gives each pixel, transparent where it gives nothing. */
function icon(paint: (x: number, y: number) => Rgba | null): string {
  const samples = new Uint8Array(32 * 32 * 4);
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 32; x++) samples.set(paint(x, y) ?? [0, 0, 0, 0], (y * 32 + x) * 4);
  const png = encodePng({ width: 32, height: 32, colorType: 6, samples, filters: [0, 1, 2, 3, 4] });
  return `data:image/png;base64,${btoa(String.fromCharCode(...png))}`;
}

/** A centred glyph about a third of the square: a letter's worth of marks. */
const glyph = (x: number, y: number) => x >= 10 && x < 22 && y >= 6 && y < 26;
const black: Rgba = [0, 0, 0, 255];
const white: Rgba = [255, 255, 255, 255];

describe("decodePng", () => {
  it("reads RGBA rows under every filter exactly", () => {
    const samples = Uint8Array.from({ length: 7 * 5 * 4 }, (_, index) => (index * 37 + 11) & 0xff);
    for (const filter of [0, 1, 2, 3, 4]) {
      const png = encodePng({ width: 7, height: 5, colorType: 6, samples, filters: [filter] });
      expect(decodePng(png)).toEqual({ width: 7, height: 5, rgba: samples });
    }
  });

  it("reads palette, greyscale and RGB icons with their transparency", () => {
    const palette = encodePng({
      width: 2,
      height: 1,
      colorType: 3,
      samples: Uint8Array.from([0, 1]),
      extra: [
        chunk("PLTE", Uint8Array.from([10, 20, 30, 200, 210, 220])),
        chunk("tRNS", Uint8Array.from([0])),
      ],
    });
    expect([...decodePng(palette)!.rgba]).toEqual([10, 20, 30, 0, 200, 210, 220, 255]);
    const greyAlpha = encodePng({
      width: 2,
      height: 1,
      colorType: 4,
      samples: Uint8Array.from([40, 128, 250, 255]),
      filters: [1],
    });
    expect([...decodePng(greyAlpha)!.rgba]).toEqual([40, 40, 40, 128, 250, 250, 250, 255]);
    const keyedGrey = encodePng({
      width: 2,
      height: 1,
      colorType: 0,
      samples: Uint8Array.from([7, 90]),
      extra: [chunk("tRNS", Uint8Array.from([0, 7]))],
    });
    expect([...decodePng(keyedGrey)!.rgba]).toEqual([7, 7, 7, 0, 90, 90, 90, 255]);
    const keyedRgb = encodePng({
      width: 2,
      height: 1,
      colorType: 2,
      samples: Uint8Array.from([1, 2, 3, 4, 5, 6]),
      extra: [chunk("tRNS", Uint8Array.from([0, 1, 0, 2, 0, 3]))],
    });
    expect([...decodePng(keyedRgb)!.rgba]).toEqual([1, 2, 3, 0, 4, 5, 6, 255]);
  });

  it("declines the PNGs no runtime writes, and refuses what is not a PNG", () => {
    const samples = new Uint8Array(4 * 4);
    expect(decodePng(encodePng({ width: 2, height: 2, colorType: 6, samples, depth: 16 }))).toBe(
      null,
    );
    expect(decodePng(encodePng({ width: 2, height: 2, colorType: 6, samples, interlace: 1 }))).toBe(
      null,
    );
    expect(
      decodePng(encodePng({ width: 257, height: 1, colorType: 0, samples: new Uint8Array(257) })),
    ).toBe(null);
    expect(() => decodePng(Uint8Array.from([1, 2, 3]))).toThrow();
  });
});

describe("faviconInk", () => {
  it("finds an icon whose marks are all dark, as a black letter on nothing", () => {
    expect(faviconInk(icon((x, y) => (glyph(x, y) ? black : null)))).toBe("dark");
    // A navy wordmark is as lost on a dark surface as a black one.
    expect(faviconInk(icon((x, y) => (glyph(x, y) ? [20, 30, 90, 255] : null)))).toBe("dark");
    // Soft edges count by how much of them there is.
    expect(faviconInk(icon((x, y) => (glyph(x, y) ? [0, 0, 0, x % 2 ? 255 : 90] : null)))).toBe(
      "dark",
    );
  });

  it("finds an icon whose marks are all light, as a white letter on nothing", () => {
    expect(faviconInk(icon((x, y) => (glyph(x, y) ? white : null)))).toBe("light");
  });

  it("leaves an icon that carries its own contrast", () => {
    // A mid-tone colour is seen on dark and on light surfaces alike.
    expect(faviconInk(icon((x, y) => (glyph(x, y) ? [26, 115, 232, 255] : null)))).toBe(null);
    // A dark mark with a light part a third of it: the light part is seen.
    expect(faviconInk(icon((x, y) => (glyph(x, y) ? (y < 13 ? white : black) : null)))).toBe(null);
    // A black square filling the icon brings its own ground, whatever is drawn on it.
    expect(faviconInk(icon((x, y) => (glyph(x, y) && x === 15 ? white : black)))).toBe(null);
  });

  it("still finds a dark icon with only a small light accent", () => {
    expect(
      faviconInk(icon((x, y) => (glyph(x, y) ? (y === 6 || y === 7 ? white : black) : null))),
    ).toBe("dark");
  });

  it("has nothing to say of an empty icon, another format, or bytes that are not an image", () => {
    expect(faviconInk(icon((x, y) => (x === 0 && y === 0 ? black : null)))).toBe(null);
    expect(faviconInk("data:image/x-icon;base64,AAABAAEAEBA=")).toBe(null);
    expect(faviconInk("data:image/png;base64,Ymx1ZQ==")).toBe(null);
    expect(faviconInk("data:image/png;base64,***")).toBe(null);
  });

  it("answers again from what it read", () => {
    const favicon = icon((x, y) => (glyph(x, y) ? black : null));
    const first = faviconInk(favicon);
    const started = performance.now();
    for (let index = 0; index < 1_000; index++) faviconInk(favicon);
    expect(faviconInk(favicon)).toBe(first);
    expect(performance.now() - started).toBeLessThan(50);
  });
});
