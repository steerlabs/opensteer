import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export interface SnapshotFile {
  readonly bytes: Buffer;
  readonly mode: number;
  readonly path: string;
}

// A digest can be pinned before the Runner is known. Keep the raw-mode format
// as the default on every Host, including Windows, until the reader opts in.
export const pluginPackageFormat = "opensteer.plugin-package/2";
export const portableSnapshotFormat = "opensteer.plugin-snapshot/2";
export const legacyPackageFormats = [pluginPackageFormat, "opensteer.plugin-package/1"] as const;
export type SnapshotFormat = typeof pluginPackageFormat | typeof portableSnapshotFormat;
export const snapshotManifestName = ".opensteer-snapshot-manifest.json";
type Format = SnapshotFormat | (typeof legacyPackageFormats)[number];

export const comparePaths = (a: string, b: string) =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));
export const digestOf = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

export class PluginPackageMismatchError extends Error {
  constructor() {
    super("Plugin package files do not match its digest");
    this.name = "PluginPackageMismatchError";
  }
}

// Keep component rules in sync with the native filesystem's validWindowsComponent.
const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/iu;
function checkPaths(files: readonly SnapshotFile[], portable: boolean) {
  const names = new Map<string, string>();
  const leaves = new Set<string>();
  for (const { path, mode } of files) {
    const parts = path.split("/");
    if (
      path.includes("\\") ||
      path.includes("\0") ||
      parts.some((part) => !part || part === "." || part === "..")
    )
      throw new Error(`Plugin package path ${JSON.stringify(path)} is not a relative file path`);
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777)
      throw new Error(`Plugin package file ${path} has an invalid mode`);
    if (leaves.has(path)) throw new Error(`Plugin package lists ${path} twice`);
    leaves.add(path);
    if (!portable) continue;
    if (parts[0]!.toLowerCase() === snapshotManifestName)
      throw new Error(`${snapshotManifestName} is reserved for the package manifest`);
    let prefix = "";
    for (const part of parts) {
      if (
        part.length > 255 ||
        !part.isWellFormed() ||
        /[<>:"|?*]|[. ]$/u.test(part) ||
        [...part].some((c) => c.charCodeAt(0) < 32) ||
        device.test(part.split(".", 1)[0]!.replace(/ +$/u, ""))
      )
        throw new Error(`Plugin package path ${JSON.stringify(path)} is invalid on Windows`);
      prefix = prefix ? prefix + "/" + part : part;
      const key = prefix.toLowerCase();
      const previous = names.get(key);
      if (previous !== undefined && (previous !== prefix || prefix === path || leaves.has(prefix)))
        throw new Error(`Plugin package paths ${previous} and ${path} collide on Windows`);
      names.set(key, prefix);
    }
  }
}

function manifest(
  files: readonly SnapshotFile[],
  format: Format,
  platform = process.platform,
): string {
  const portable = format === portableSnapshotFormat;
  checkPaths(files, portable || platform === "win32");
  const entries = files
    .map(({ path, mode, bytes }) => ({
      path,
      ...(portable ? { executable: (mode & 0o111) !== 0 } : { mode }),
      size: bytes.byteLength,
      sha256: digestOf(bytes),
    }))
    .sort((a, b) => comparePaths(a.path, b.path));
  return canonicalJson({ format, files: entries });
}

export function pluginPackageManifest(
  files: readonly SnapshotFile[],
  format: SnapshotFormat = pluginPackageFormat,
): string {
  return manifest(files, format);
}

export function pluginSnapshotDigest(
  files: readonly SnapshotFile[],
  format: SnapshotFormat = pluginPackageFormat,
): string {
  return digestOf(pluginPackageManifest(files, format));
}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** As a walk meets paths: the names in one folder compared, each folder's files at its place. */
const byFolder = (compare: (a: string, b: string) => number) => (a: string, b: string) => {
  const left = a.split("/");
  const right = b.split("/");
  const differs = left.findIndex((name, index) => name !== right[index]);
  return compare(left[differs] ?? "", right[differs] ?? "");
};
const nameOrders = [
  (a: string, b: string) => a.localeCompare(b),
  (a: string, b: string) => a.localeCompare(b, "en"),
  byCodeUnit,
];

/**
 * Whether `digest` names these files for a version that recorded no format. Before 2026-11-18
 * (#699) a digest ran each file's path, mode and bytes together, folder by folder and later by
 * whole path, in an order that followed the computer's language. This one's language, English and
 * no language are tried; a package made in another one and moved since is left as it is.
 */
export function namesFilesWithoutFormat(files: readonly SnapshotFile[], digest: string): boolean {
  return (
    nameOrders
      .flatMap((compare) => [byFolder(compare), compare])
      .some((order) => {
        const hash = createHash("sha256");
        for (const { path, mode, bytes } of files.toSorted((a, b) => order(a.path, b.path)))
          hash.update(path).update("\0").update(String(mode)).update("\0").update(bytes);
        return hash.digest("hex") === digest;
      }) || legacyPackageFormats.some((format) => digestOf(manifest(files, format)) === digest)
  );
}

/** Only portable trees and Windows filesystems need a metadata sidecar. */
export function needsSnapshotManifest(format: Format): boolean {
  return format === portableSnapshotFormat || process.platform === "win32";
}

/** A pinned digest determines the format, regardless of the receiving OS. */
export function matchingManifest(
  files: readonly SnapshotFile[],
  digest: string,
): string | undefined {
  for (const format of legacyPackageFormats) {
    const legacy = manifest(files, format);
    if (digestOf(legacy) === digest) return needsSnapshotManifest(format) ? legacy : undefined;
  }
  try {
    const portable = manifest(files, portableSnapshotFormat);
    if (digestOf(portable) === digest) return portable;
  } catch {
    // A changed POSIX package may contain names that cannot be portable.
  }
  throw new PluginPackageMismatchError();
}

const storedManifest = z.object({
  format: z.enum([portableSnapshotFormat, ...legacyPackageFormats]),
  files: z.array(
    z.object({
      path: z.string(),
      executable: z.boolean().optional(),
      mode: z.number().int().min(0).max(0o777).optional(),
    }),
  ),
});

/** NTFS has no +x bit. Only take intent from metadata, then rebuild the entire manifest
 * from the actual tree. POSIX always verifies the executable bit on disk. */
export function restoreSnapshot(
  files: SnapshotFile[],
  text: string,
  platform = process.platform,
): SnapshotFile[] {
  try {
    let format: Format = portableSnapshotFormat;
    if (platform === "win32") {
      const stored = storedManifest.parse(JSON.parse(text));
      format = stored.format;
      const byPath = new Map(stored.files.map((entry) => [entry.path, entry]));
      files = files.map((file) => {
        const entry = byPath.get(file.path);
        if (!entry) throw new PluginPackageMismatchError();
        const mode =
          format === portableSnapshotFormat ? (entry.executable ? 0o755 : 0o644) : entry.mode!;
        return { ...file, mode };
      });
    }
    if (manifest(files, format, platform) === text) return files;
  } catch {
    // Invalid metadata and changes to the tree are both cache misses.
  }
  throw new PluginPackageMismatchError();
}

/** A Windows scanner can hold a newly written file across rename or removal. */
export async function retryPluginFileOperation<T>(work: () => Promise<T>): Promise<T> {
  if (process.platform !== "win32") return work();
  const deadline = Date.now() + 5_000;
  for (let wait = 50; ; wait = Math.min(500, wait * 2)) {
    try {
      return await work();
    } catch (error) {
      if (
        !["EPERM", "EBUSY", "EACCES"].includes(nodeErrorCode(error) ?? "") ||
        Date.now() >= deadline
      )
        throw error;
      await delay(Math.min(wait, deadline - Date.now()));
    }
  }
}
