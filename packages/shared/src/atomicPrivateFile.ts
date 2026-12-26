/** Crash-safe creation and replacement of mode-0600 files in a private directory. */

import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isNodeError } from "./nodeError.js";
import {
  readBoundedRegularFile,
  setPrivateDirectoryMode,
  setPrivateFileMode,
  setPrivateHandleMode,
  syncDirectory,
} from "./privateFiles.js";

export interface CreatePrivateFileOptions {
  readonly mode?: number;
  /** Default true: chmod the parent directory to 0700 on POSIX. Pass false for caller-owned paths. */
  readonly secureDirectory?: boolean;
}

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
 * Any newly created parent chain is tightened and flushed from its existing
 * parent down so a crash cannot orphan files placed inside it.
 */
export async function securePrivateDirectory(path: string): Promise<void> {
  const firstCreated = await mkdir(path, { mode: 0o700, recursive: true });
  if (firstCreated) {
    await syncCreatedDirectories(firstCreated, path, true);
  } else {
    await setPrivateDirectoryMode(path);
  }
}

async function syncCreatedDirectories(
  firstCreated: string | undefined,
  leaf: string,
  secure: boolean,
): Promise<void> {
  if (!firstCreated) return;
  const created: string[] = [];
  let current = resolve(leaf);
  const stop = resolve(firstCreated);
  for (;;) {
    created.push(current);
    if (current === stop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  created.reverse();
  if (secure) {
    for (const directory of created) await setPrivateDirectoryMode(directory);
  }
  const preExistingParent = dirname(stop);
  if (preExistingParent !== stop) await syncDirectory(preExistingParent);
  for (const directory of created) await syncDirectory(directory);
}

/**
 * Publishes content under `path` only if nothing claimed the name first. The
 * file is written and flushed under a temporary name in the same folder before
 * `link` publishes the real name, so a crash never leaves a zero-byte or half-
 * written file at `path`, and a second process racing creation keeps the first
 * writer's file untouched. Both winner and loser flush the directory so neither
 * returns before the winning entry is durable. Returns true when this call created `path`.
 */
export async function createPrivateFileAtomically(
  path: string,
  content: string | Uint8Array,
  options?: CreatePrivateFileOptions,
): Promise<boolean> {
  const temporary = await writePrivateTemporaryFile(path, content, options);
  let created = false;
  try {
    await link(temporary, path);
    created = true;
  } catch (error) {
    if (!isNodeError(error) || error.code !== "EEXIST") throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  await syncDirectory(dirname(path));
  return created;
}

/** The replacements of each path that are under way, numbered as they were asked for. */
const replacements = new Map<string, { open: number; asked: number; published: number }>();

/**
 * Replaces `path` whole. A reader either sees the previous content or the new
 * content, never a partial write, and the directory sync makes the rename
 * survive a crash. Of several at once, the one asked for last stays, however
 * long each takes to write; none waits for another's writing, only for its
 * publication.
 */
export async function replacePrivateFileAtomically(
  path: string,
  content: string,
  assertCurrent?: () => void | Promise<void>,
): Promise<void> {
  const line = replacements.get(path) ?? { open: 0, asked: 0, published: 0 };
  replacements.set(path, line);
  line.open += 1;
  const turn = (line.asked += 1);
  try {
    const temporary = await writePrivateTemporaryFile(path, content);
    try {
      await serializePrivateFileCommit(path, async () => {
        await assertCurrent?.();
        // One asked for later is there already, and would have replaced this one.
        if (turn < line.published) return rm(temporary, { force: true });
        await rename(temporary, path);
        await setPrivateFileMode(path);
        await syncDirectory(dirname(path));
        line.published = turn;
      });
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  } finally {
    line.open -= 1;
    if (line.open === 0) replacements.delete(path);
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
  options?: CreatePrivateFileOptions,
): Promise<string> {
  const mode = options?.mode ?? 0o600;
  const directory = dirname(path);
  if (options?.secureDirectory === false) {
    const firstCreated = await mkdir(directory, { mode: 0o700, recursive: true });
    await syncCreatedDirectories(firstCreated, directory, false);
  } else {
    await securePrivateDirectory(directory);
  }
  const temporary = `${path}.tmp-${randomUUID()}`;
  const handle = await open(temporary, "wx", mode);
  let ready = false;
  try {
    await setPrivateHandleMode(handle, mode);
    await handle.writeFile(typeof content === "string" ? Buffer.from(content, "utf8") : content);
    await handle.sync();
    ready = true;
  } finally {
    await handle.close();
    if (!ready) await rm(temporary, { force: true }).catch(() => undefined);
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
