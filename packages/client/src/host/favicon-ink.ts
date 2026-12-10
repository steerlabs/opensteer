import { unzlibSync } from "fflate";

/**
 * Which way a site icon's own marks lean, read from its pixels: `dark` when nearly all of them
 * are too dark to be seen on a dark surface, `light` when nearly all are too light to be seen on
 * a light one. An icon whose marks carry their own contrast (a coloured mark, a glyph on its own
 * filled ground) leans neither way, and neither does one that cannot be read.
 *
 * It describes the icon, not where it is drawn: a surface its marks would vanish into draws it
 * on a backing of the other tone, and every other surface draws it as it is.
 */
export type FaviconInk = "dark" | "light";

/**
 * Relative luminance at which a mark still clears 3:1, the floor for a graphic to be seen at all
 * (WCAG 1.4.11), against the darkest and the lightest surfaces an icon is drawn on.
 */
const seenOnDark = 0.15;
const seenOnLight = 0.3;
/** Marks fewer than this share of an icon can be seen do not make it legible. */
const legibleShare = 0.2;
/** An icon that fills this much of its square brings its own ground. */
const ownGround = 0.9;
/** An icon with less ink than this has nothing to judge. */
const leastInk = 0.02;
/** Normalized icons are 32×32; anything far larger is not a favicon this reads. */
const largestSide = 256;
const cacheLimit = 128;

const pngPrefix = "data:image/png;base64,";
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const cache = new Map<string, FaviconInk | null>();
let linear: Float32Array | undefined;

/**
 * The lean of a favicon (a `data:image/png` URL, the form every browser runtime normalizes its
 * icons to), or null for one with none or that is not a PNG this reads. Answers are kept per
 * icon, so a list of the same few icons reads each one once.
 */
export function faviconInk(favicon: string): FaviconInk | null {
  const known = cache.get(favicon);
  // Read again, an icon moves to the back of the line, so the one let go is the one unseen longest.
  const ink = known !== undefined ? known : measure(favicon);
  cache.delete(favicon);
  cache.set(favicon, ink);
  if (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
  return ink;
}

function measure(favicon: string): FaviconInk | null {
  if (!favicon.startsWith(pngPrefix)) return null;
  let image: DecodedPng | null;
  try {
    image = decodePng(base64Bytes(favicon.slice(pngPrefix.length)));
  } catch {
    return null;
  }
  if (!image) return null;
  linear ??= Float32Array.from({ length: 256 }, (_, value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const { width, height, rgba } = image;
  let ink = 0;
  let onDark = 0;
  let onLight = 0;
  for (let index = 0; index < rgba.length; index += 4) {
    const weight = rgba[index + 3]! / 255;
    if (!weight) continue;
    const luminance =
      0.2126 * linear[rgba[index]!]! +
      0.7152 * linear[rgba[index + 1]!]! +
      0.0722 * linear[rgba[index + 2]!]!;
    ink += weight;
    if (luminance >= seenOnDark) onDark += weight;
    if (luminance <= seenOnLight) onLight += weight;
  }
  const area = width * height;
  if (ink < area * leastInk || ink >= area * ownGround) return null;
  if (onDark < ink * legibleShare) return "dark";
  if (onLight < ink * legibleShare) return "light";
  return null;
}

function base64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  /** Straight (not premultiplied) RGBA, row by row. */
  readonly rgba: Uint8Array;
}

/**
 * An 8-bit, non-interlaced PNG's pixels (greyscale, RGB, palette, each with or without alpha),
 * or null for any other PNG. Throws on bytes that are not a PNG at all.
 */
export function decodePng(bytes: Uint8Array): DecodedPng | null {
  if (pngSignature.some((value, index) => bytes[index] !== value)) throw new Error("Not a PNG");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colorType = -1;
  let palette: Uint8Array | undefined;
  let transparency: Uint8Array | undefined;
  const data: Uint8Array[] = [];
  let dataLength = 0;
  for (let offset = 8; offset + 8 <= bytes.length;) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (body.length !== length) throw new Error("Truncated PNG");
    offset += 12 + length;
    if (type === "IHDR") {
      if (length !== 13) throw new Error("Malformed PNG header");
      const header = new DataView(body.buffer, body.byteOffset, length);
      width = header.getUint32(0);
      height = header.getUint32(4);
      const [depth, color, compression, filter, interlace] = body.subarray(8, 13);
      if (depth !== 8 || compression !== 0 || filter !== 0 || interlace !== 0) return null;
      colorType = color!;
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") transparency = body;
    else if (type === "IDAT") {
      data.push(body);
      dataLength += length;
    } else if (type === "IEND") break;
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels || !width || !height || width > largestSide || height > largestSide) return null;
  if (colorType === 3 && !palette) return null;
  const compressed = new Uint8Array(dataLength);
  let at = 0;
  for (const chunk of data) {
    compressed.set(chunk, at);
    at += chunk.length;
  }
  const stride = width * channels;
  // Into a buffer the image's own size: a site's icon cannot make this inflate more than that.
  const raw = unzlibSync(compressed, { out: new Uint8Array(height * (stride + 1)) });
  if (raw.length < height * (stride + 1)) throw new Error("Truncated PNG");
  const pixels = new Uint8Array(height * stride);
  for (let row = 0; row < height; row++) {
    const filter = raw[row * (stride + 1)];
    const source = row * (stride + 1) + 1;
    const target = row * stride;
    for (let column = 0; column < stride; column++) {
      const left = column >= channels ? pixels[target + column - channels]! : 0;
      const up = row ? pixels[target - stride + column]! : 0;
      const corner = row && column >= channels ? pixels[target - stride + column - channels]! : 0;
      const value = raw[source + column]!;
      let predicted: number;
      if (filter === 0) predicted = 0;
      else if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - corner;
        const toLeft = Math.abs(estimate - left);
        const toUp = Math.abs(estimate - up);
        const toCorner = Math.abs(estimate - corner);
        predicted = toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner;
      } else throw new Error("Unknown PNG filter");
      pixels[target + column] = (value + predicted) & 0xff;
    }
  }
  // Greyscale and RGB name one transparent colour, in 16-bit samples whose low byte is the value.
  const key = colorType === 0 || colorType === 2 ? transparency : undefined;
  const rgba = new Uint8Array(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel++) {
    const from = pixel * channels;
    const to = pixel * 4;
    if (colorType === 3) {
      const entry = pixels[from]!;
      rgba[to] = palette![entry * 3] ?? 0;
      rgba[to + 1] = palette![entry * 3 + 1] ?? 0;
      rgba[to + 2] = palette![entry * 3 + 2] ?? 0;
      rgba[to + 3] = transparency?.[entry] ?? 255;
    } else if (colorType === 0 || colorType === 4) {
      rgba[to] = rgba[to + 1] = rgba[to + 2] = pixels[from]!;
      rgba[to + 3] = colorType === 4 ? pixels[from + 1]! : key && pixels[from] === key[1] ? 0 : 255;
    } else {
      rgba[to] = pixels[from]!;
      rgba[to + 1] = pixels[from + 1]!;
      rgba[to + 2] = pixels[from + 2]!;
      rgba[to + 3] =
        colorType === 6
          ? pixels[from + 3]!
          : key && rgba[to] === key[1] && rgba[to + 1] === key[3] && rgba[to + 2] === key[5]
            ? 0
            : 255;
    }
  }
  return { width, height, rgba };
}
