import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isLoopbackHostname } from "@opensteer/core";
import type { MacAppLaunch } from "@opensteer/integration-core/local-mcp";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import { unzipSync } from "fflate";

export const catalogBlobs = "https://catalog.opensteer.com/blobs/";
/** An app here is a few files: its program, its icon, its property list and its signature. */
const maximumEntries = 200;
const maximumUnpackedBytes = 400 * 1_024 * 1_024;
const downloadTimeoutMs = 110_000;

/** Where an archive may come from: the catalog, and this computer itself in a development build. */
export function assertArchiveUrl(launch: MacAppLaunch, development: boolean): URL {
  const url = new URL(launch.url);
  const local =
    development &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    isLoopbackHostname(url.hostname);
  if (
    url.username ||
    url.password ||
    (!local && launch.url !== `${catalogBlobs}${launch.sha256}.zip`)
  )
    throw new Error("The plugin's app is not from the Opensteer catalog.");
  return url;
}

/** Streams the archive to `file`, and keeps it only when it is byte for byte the one named. */
export async function downloadPluginApp(
  launch: MacAppLaunch,
  file: string,
  options: {
    readonly development: boolean;
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
    readonly signal: AbortSignal;
  },
): Promise<void> {
  const url = assertArchiveUrl(launch, options.development);
  const response = await options.fetch(url.toString(), {
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(downloadTimeoutMs)]),
  });
  if (response.status !== 200 || !response.body)
    throw new Error(`The plugin's app could not be downloaded (HTTP ${response.status}).`);
  const hash = createHash("sha256");
  let received = 0;
  const target = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag(),
    0o600,
  );
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      received += chunk.byteLength;
      if (received > launch.size) throw new Error("The plugin's app is larger than it should be.");
      hash.update(chunk);
      await target.writeFile(chunk);
    }
  } finally {
    await target.close();
  }
  if (received !== launch.size || hash.digest("hex") !== launch.sha256)
    throw new Error("The plugin's app is not the one its plugin names.");
}

/** Copies an archive kept on this Mac to `file`, if it still is byte for byte the one named. */
export async function takeKeptArchive(
  kept: string,
  file: string,
  { sha256 }: MacAppLaunch,
): Promise<boolean> {
  const bytes = await readFile(kept).catch(() => null);
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sha256) return false;
  await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
  return true;
}

/**
 * Unpacks `<name>.app` into `directory`. Only regular files are ever made, each a path inside that
 * one bundle: a link in the archive becomes a file of its text, which the bundle's signature then
 * refuses.
 */
export async function unpackPluginApp(
  file: string,
  directory: string,
  name: string,
  maximumBytes = maximumUnpackedBytes,
): Promise<string> {
  const bundle = `${name}.app`;
  let entries = 0;
  let bytes = 0;
  const files = unzipSync(await readFile(file), {
    filter: (entry) => {
      entries += 1;
      // What it takes unpacked, never what it says: one packed as it is may say anything.
      bytes += entry.compression === 0 ? entry.size : entry.originalSize;
      const folder = entry.name.endsWith("/");
      const parts = (folder ? entry.name.slice(0, -1) : entry.name).split("/");
      if (
        entries > maximumEntries ||
        bytes > maximumBytes ||
        parts[0] !== bundle ||
        parts.some((part) => part === "" || part === "." || part === ".." || /[\\\0]/u.test(part))
      )
        throw new Error("The plugin's app is not packed as one.");
      return !folder;
    },
  });
  for (const [entry, content] of Object.entries(files)) {
    const target = path.join(directory, ...entry.split("/"));
    await mkdir(path.dirname(target), { mode: 0o755, recursive: true });
    const program = path.dirname(entry) === `${bundle}/Contents/MacOS`;
    await writeFile(target, content, { flag: "wx", mode: program ? 0o755 : 0o644 });
  }
  return path.join(directory, bundle);
}
