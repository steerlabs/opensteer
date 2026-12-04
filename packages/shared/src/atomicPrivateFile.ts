/** Crash-safe creation and replacement of mode-0600 files in a private directory. */

import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isNodeError } from "./nodeError.js";
import {
  readBoundedRegularFile,
  setPrivateDirectoryMode,
  setPrivateFileMode,
  syncDirectory,
} from "./privateFiles.js";

export interface PrivateFileErrors {
  /** The file is missing a regular-file shape, oversized, or changed under the read. */
  readonly invalid: () => Error;
  /** The file carries group or other permission bits. */
  readonly exposed: () => Error;
}

/**
 * Deliberately weaker than `ensurePrivateDirectory`: a runtime data directory
 * is routinely a symlink into a mounted volume, so the real-directory
 * assertion that guards read paths would refuse legitimate deployments here.
 */
export async function securePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { mode: 0o700, recursive: true });
  await setPrivateDirectoryMode(path);
}

/**
 * Publishes content under `path` only if nothing claimed the name first. The
 * hard link is the primitive that makes first-writer-wins observable: a second
 * process racing the same creation loses the link and keeps the existing file.
 */
export async function createPrivateFileAtomically(
  path: string,
  content: string | Uint8Array,
): Promise<void> {
  const temporary = await writePrivateTemporaryFile(path, content);
  try {
    await link(temporary, path);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "EEXIST") throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  await syncDirectory(dirname(path));
}

/**
 * Replaces `path` whole. A reader either sees the previous content or the new
 * content, never a partial write, and the directory sync makes the rename
 * survive a crash.
 */
export async function replacePrivateFileAtomically(
  path: string,
  content: string,
  assertCurrent?: () => void | Promise<void>,
): Promise<void> {
  const temporary = await writePrivateTemporaryFile(path, content);
  try {
    await serializePrivateFileCommit(path, async () => {
      await assertCurrent?.();
      await rename(temporary, path);
      await setPrivateFileMode(path);
      await syncDirectory(dirname(path));
    });
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Only an exclusive directory owner may discard writes that never reached their committed name. */
export async function discardPrivateFileTemporaryFiles(
  directory: string,
  isCommittedName: (name: string) => boolean,
): Promise<void> {
  const names = await readdir(directory).catch((error: unknown) => {
    if (isNodeError(error) && error.code === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    const target = privateFileTemporaryTarget(name);
    if (target && isCommittedName(target)) await rm(join(directory, name), { force: true });
  }
}

export function privateFileTemporaryTarget(name: string): string | undefined {
  const match =
    /^(.*)\.tmp-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.exec(name) ??
    // ProtectedJsonFile uses the older private-file publication convention.
    /^\.(.*)\.[1-9][0-9]*\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/u.exec(
      name,
    );
  return match?.[1];
}

export async function readPrivateFileText(
  path: string,
  maximumBytes: number,
  errors: PrivateFileErrors,
): Promise<string | undefined> {
  // An atomic replace between the metadata check and the open is a newer file, not corruption.
  for (let attempt = 1; ; attempt += 1) {
    let replaced = false;
    try {
      const bytes = await readBoundedRegularFile(path, maximumBytes, {
        changedError: () => {
          replaced = true;
          return errors.invalid();
        },
        invalidFileError: errors.invalid,
        missing: "null",
        sizeError: errors.invalid,
        validateMetadata: (metadata) => {
          if (process.platform !== "win32" && (metadata.mode & 0o077) !== 0) throw errors.exposed();
        },
      });
      return bytes?.toString("utf8");
    } catch (error) {
      if (replaced && attempt < privateFileReadAttempts) continue;
      throw error;
    }
  }
}

const privateFileReadAttempts = 3;

async function writePrivateTemporaryFile(
  path: string,
  content: string | Uint8Array,
): Promise<string> {
  await securePrivateDirectory(dirname(path));
  const temporary = `${path}.tmp-${randomUUID()}`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(typeof content === "string" ? Buffer.from(content, "utf8") : content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return temporary;
}

const privateFileCommits = new Map<string, Promise<unknown>>();
/** Serialize only publication, including an already-issued rename, across replacement owners. */
export function serializePrivateFileCommit<T>(
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  const result = (privateFileCommits.get(path) ?? Promise.resolve())
    .catch(() => undefined)
    .then(operation);
  privateFileCommits.set(path, result);
  const release = () => {
    if (privateFileCommits.get(path) === result) privateFileCommits.delete(path);
  };
  void result.then(release, release);
  return result;
}
