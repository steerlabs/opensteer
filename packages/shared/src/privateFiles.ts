/** Private-file identity, permissions, and bounded I/O. */

import { chmodSync, constants, lstatSync, mkdirSync, type Stats } from "node:fs";
import path from "node:path";
import { chmod, lstat, mkdir, open, rm, stat, type FileHandle } from "node:fs/promises";
import { isNodeError } from "./nodeError.js";

export function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
}

/** `noFollow` is the flag that refuses a link: at the end of the path unless a caller says more. */
export async function ensurePrivateDirectory(
  directory: string,
  invalidMessage = "Private data path must be a real directory.",
  noFollow = noFollowFlag(),
): Promise<void> {
  await mkdir(directory, { mode: 0o700, recursive: true });
  if (process.platform === "win32") {
    assertRealDirectory(await lstat(directory), invalidMessage);
    return;
  }
  // Closed to others through what was opened, which no name put in its place since can change.
  const opened = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | noFollow).catch(
    (cause: unknown) => {
      if (isNodeError(cause) && (cause.code === "ELOOP" || cause.code === "ENOTDIR"))
        throw new Error(invalidMessage, { cause });
      throw cause;
    },
  );
  try {
    await setPrivateHandleMode(opened, 0o700);
  } finally {
    await opened.close();
  }
}

export function ensurePrivateDirectorySync(
  directory: string,
  invalidMessage = "Private data path must be a real directory.",
): void {
  mkdirSync(directory, { mode: 0o700, recursive: true });
  assertRealDirectory(lstatSync(directory), invalidMessage);
  if (process.platform !== "win32") chmodSync(directory, 0o700);
}

export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function setPrivateDirectoryMode(directory: string, mode = 0o700): Promise<void> {
  if (process.platform !== "win32") await chmod(directory, mode);
}

/**
 * Tightens an existing private directory only when group/other permission bits are set.
 * Already-tight directories (including 0500) are left untouched without calling chmod;
 * on a read-only filesystem, EROFS is ignored unless group/other have write bits.
 */
export async function tightenPrivateDirectory(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const metadata = await stat(directory);
  const mode = metadata.mode & 0o777;
  if ((mode & 0o077) === 0) return;
  try {
    await chmod(directory, mode & 0o700);
  } catch (error) {
    if (isNodeError(error) && error.code === "EROFS" && (mode & 0o022) === 0) return;
    throw error;
  }
}

export async function setPrivateFileMode(filePath: string, mode = 0o600): Promise<void> {
  if (process.platform !== "win32") await chmod(filePath, mode);
}

export async function setFileMode(filePath: string, mode: number): Promise<void> {
  await chmod(filePath, mode);
}

export async function setPrivateHandleMode(handle: FileHandle, mode: number): Promise<void> {
  if (process.platform !== "win32") await handle.chmod(mode);
}

export interface OpenPrivateFileOptions {
  /** Return undefined instead of throwing when no entry exists at the path (never on a dangling link). */
  readonly allowMissing?: boolean;
  /** Follow symbolic links (for operator-named files such as mounted secrets). Default false. */
  readonly followLinks?: boolean;
}

/**
 * Opens an existing file for reading without following symbolic links by default.
 * Returns undefined only when `allowMissing` is true and no entry exists at `filePath`
 * (a dangling symlink is still refused on both POSIX and Windows).
 */
export async function openPrivateFileForRead(
  filePath: string,
  options: OpenPrivateFileOptions = {},
): Promise<FileHandle | undefined> {
  const flags =
    constants.O_RDONLY | constants.O_NONBLOCK | (options.followLinks ? 0 : noFollowFlag());
  try {
    return await open(filePath, flags);
  } catch (error) {
    if (options.allowMissing && isNodeError(error) && error.code === "ENOENT") {
      if (options.followLinks || process.platform === "win32") {
        const entry = await lstat(filePath).catch(() => undefined);
        if (entry) throw error;
      }
      return undefined;
    }
    throw error;
  }
}

export async function assertRegularFile(filePath: string, label: string): Promise<void> {
  const metadata = await lstat(filePath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} must be a real regular file.`);
  }
}

export function assertRegularFileSync(filePath: string, label: string): void {
  const metadata = lstatSync(filePath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} must be a real regular file.`);
  }
}

export async function readBounded(
  handle: FileHandle,
  maximumBytes: number,
  sizeError: () => Error,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total <= maximumBytes) {
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1_024, maximumBytes + 1 - total));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, total);
    if (bytesRead === 0) break;
    chunks.push(buffer.subarray(0, bytesRead));
    total += bytesRead;
  }
  if (total > maximumBytes) throw sizeError();
  return Buffer.concat(chunks, total);
}

interface BoundedRegularFileOptions {
  readonly changedError: () => Error;
  readonly invalidFileError: () => Error;
  readonly minimumBytes?: number;
  readonly missing?: "null" | "throw";
  readonly sizeError: () => Error;
  readonly validateMetadata?: (metadata: Stats) => void;
}

export async function readBoundedRegularFile(
  filePath: string,
  maximumBytes: number,
  options: BoundedRegularFileOptions,
): Promise<Buffer | null> {
  let before: Stats;
  try {
    before = await lstat(filePath);
  } catch (error) {
    if (options.missing === "null" && isNodeError(error) && error.code === "ENOENT") return null;
    throw error;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.size < (options.minimumBytes ?? 0)) {
    throw options.invalidFileError();
  }
  if (before.size > maximumBytes) throw options.sizeError();
  options.validateMetadata?.(before);
  let handle: FileHandle;
  try {
    handle = await open(filePath, constants.O_RDONLY | noFollowFlag());
  } catch (error) {
    if (options.missing === "null" && isNodeError(error) && error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw options.changedError();
    }
    if (opened.size < (options.minimumBytes ?? 0)) throw options.invalidFileError();
    if (opened.size > maximumBytes) throw options.sizeError();
    options.validateMetadata?.(opened);
    return await readBounded(handle, maximumBytes, options.sizeError);
  } finally {
    await handle.close();
  }
}

function assertRealDirectory(metadata: Stats, message: string): void {
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) throw new Error(message);
}

/** Remove one plugin's state without traversing a symlink in its parent path. */
export async function removePluginData(directory: string, pluginId: string): Promise<void> {
  assertPluginDataId(pluginId);
  const root = path.resolve(directory);
  const target = path.resolve(root, pluginId);
  if (path.dirname(target) !== root) throw new Error("Invalid plugin data path");
  let parent = root;
  const parents: string[] = [];
  while (true) {
    parents.push(parent);
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  for (const ancestor of parents.reverse()) {
    try {
      const metadata = await lstat(ancestor);
      if (metadata.isSymbolicLink() || !metadata.isDirectory())
        throw new Error("Plugin data parent must be a real directory");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return;
      throw error;
    }
  }
  // rm unlinks symlinks, including the target itself, without following them.
  await rm(target, { recursive: true, force: true });
}

export function assertPluginDataId(pluginId: string): void {
  if (!/^[a-zA-Z0-9_-]{1,120}$/.test(pluginId)) throw new Error("Invalid plugin id");
}
