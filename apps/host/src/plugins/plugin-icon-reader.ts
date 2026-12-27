import { once } from "node:events";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { Cache, Duration, Effect, Exit, Semaphore } from "effect";
import sharp from "sharp";
import { safeLookup } from "@opensteer/plugin-engine-utils/safe-dns";
import {
  defaultUrlPolicy,
  httpsOnlyUrlPolicy,
  parseDestination,
  type UrlPolicy,
} from "@opensteer/plugin-engine-utils/url-policy";
import { pluginIconImageMaxBytes, pluginIconMaxBytes } from "@opensteer/protocol/plugins";
import { iconImageType } from "@opensteer/shared/imageType";
import { inlineIconBytes, type PluginIconOrigin, type PluginIconSource } from "./plugin-icons.js";

/** Every icon is served at this size, a tile's largest at three device pixels per point. */
const side = 128;
const largestRaster = 4_096;
/** An SVG too wide to draw at density 1 within this is refused, so every render stays small. */
const largestSvgRender = 1_024;

/**
 * Icon bytes as the one small image every client draws: a `side`-pixel WebP, decoded and
 * rendered here so no client ever parses a plugin's SVG or a raster of unbounded size. An SVG is
 * rendered at the density that draws it at that size; librsvg reads nothing outside the bytes.
 */
async function normalize(bytes: Uint8Array): Promise<string | null> {
  if (bytes.byteLength === 0 || bytes.byteLength > pluginIconMaxBytes) return null;
  const type = iconImageType(bytes);
  if (!type) return null;
  const svg = type === "image/svg+xml";
  const limitInputPixels = svg ? false : largestRaster * largestRaster;
  const { width = 0, height = 0 } = await sharp(bytes, { limitInputPixels }).metadata();
  const longest = Math.max(width, height);
  if (!longest) return null;
  const density = svg ? Math.min(Math.max((72 * side) / longest, 1), 100_000) : undefined;
  if (density !== undefined && (longest * density) / 72 > largestSvgRender) return null;
  const image = await sharp(bytes, { limitInputPixels, ...(density ? { density } : {}) })
    // WebP keeps no EXIF, so a JPEG's orientation is applied to its pixels first.
    .rotate()
    .resize(side, side, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ quality: 90, alphaQuality: 100 })
    .toBuffer();
  return image.byteLength > pluginIconImageMaxBytes
    ? null
    : `data:image/webp;base64,${image.toString("base64")}`;
}

/**
 * One read of an icon address: 200 only (redirects are not followed), at most `pluginIconMaxBytes`.
 * The connection is closed however the read ends.
 */
async function fetchIcon(policy: UrlPolicy, src: string, signal: AbortSignal) {
  // An address written as an IP is checked here, and a name by what it resolves to.
  const url = parseDestination(src, policy);
  if (!url) return null;
  const request = (url.protocol === "https:" ? https : http).get(url, {
    // No pooled connection, which could have been opened without this policy.
    agent: false,
    lookup: safeLookup(policy),
    signal,
    headers: { accept: "image/svg+xml,image/png,image/webp,image/jpeg" },
  });
  request.on("error", () => {});
  try {
    const [response] = (await once(request, "response")) as [IncomingMessage];
    if (response.statusCode !== 200) return null;
    if (Number(response.headers["content-length"] ?? 0) > pluginIconMaxBytes) return null;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      total += chunk.byteLength;
      if (total > pluginIconMaxBytes) return null;
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    request.destroy();
  }
}

/**
 * Reads plugin icons as small WebP data URIs. Each source is read once, at most eight at a time
 * across every request, and kept; one that gave no image is tried again after five minutes.
 * Only the fetch is timed: drawing can't be cancelled, so it keeps its permit until it settles,
 * and the size limits above are what bound it.
 */
export const pluginIconReader = (
  policies: Readonly<Record<PluginIconOrigin, UrlPolicy>>,
  stopping?: AbortSignal,
) =>
  Effect.gen(function* () {
    const permits = yield* Semaphore.make(8);
    const read = (key: string) => {
      const [origin, src] = JSON.parse(key) as [PluginIconOrigin, string];
      const bytes = inlineIconBytes(src);
      const fetched: Effect.Effect<Uint8Array | null, unknown> = bytes
        ? Effect.succeed(bytes)
        : Effect.tryPromise((signal) =>
            fetchIcon(
              policies[origin],
              src,
              stopping ? AbortSignal.any([signal, stopping]) : signal,
            ),
          ).pipe(Effect.timeout("10 seconds"));
      return fetched.pipe(
        Effect.flatMap((found) =>
          found === null ? Effect.succeed(null) : Effect.tryPromise(() => normalize(found)),
        ),
        Effect.catch(() => Effect.succeed(null)),
        permits.withPermits(1),
      );
    };
    const images = yield* Cache.makeWith(read, {
      capacity: 512,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value !== null ? Duration.infinity : Duration.minutes(5),
    });
    return ({ src, origin }: PluginIconSource): Effect.Effect<string | null> =>
      Cache.get(images, JSON.stringify([origin, src]));
  });

export type PluginIconReader = Effect.Success<ReturnType<typeof pluginIconReader>>;

/** The images for these sources; a source with no image is left out. */
export const readPluginIcons = (
  read: PluginIconReader,
  sources: ReadonlyMap<string, PluginIconSource>,
) =>
  Effect.forEach(
    sources,
    ([ref, source]) =>
      Effect.map(read(source), (image) => (image === null ? [] : [{ ref, image }])),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((icons) => icons.flat()));

/** The Home's own reader. It keeps what it read for as long as the Host runs. */
export function homePluginIcons(stopping: AbortSignal) {
  const read = Effect.runSync(
    pluginIconReader(
      {
        catalog: defaultUrlPolicy,
        // A plugin names its own icon, so it is read only from a public HTTPS address.
        plugin: httpsOnlyUrlPolicy,
      },
      stopping,
    ),
  );
  return (sources: ReadonlyMap<string, PluginIconSource>) =>
    Effect.runPromise(readPluginIcons(read, sources));
}
