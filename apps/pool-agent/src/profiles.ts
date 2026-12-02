/**
 * Round G: a slot's profile disk, made and erased by the agent, the only party on the host (the
 * provisioner reaches a pool host only through the administration interface).
 *
 * The path is derived from the slot id alone, never from a path the provisioner sends: a file
 * under the profiles root named by a digest of the id, so no slot id reaches a file elsewhere
 * or another slot's. A profile that is there is kept exactly as it is and never formatted, so a
 * slot made again (a replaced host instance, at a higher term) finds the person's profile. A new
 * one is made under a temporary name and linked into place only once its filesystem is written,
 * so a failed make leaves nothing under the slot's name.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { noFollowFlag, syncDirectory } from "@opensteer/shared/privateFiles";

const mib = 1024 * 1024;
const makingPrefix = ".making-";
const wipeChunkBytes = mib;
const wipeBlockBytes = 4096;

export function profileFileName(slotId: string): string {
  return `slot-${createHash("sha256").update(slotId).digest("hex")}.ext4`;
}

export function profilePathFor(root: string, slotId: string): string {
  return join(root, profileFileName(slotId));
}

/** Round H: a new profile would make the profiles exceed the filesystem they are on. */
export class ProfilesFull extends Error {
  override readonly name = "ProfilesFull";
}

/** Writes a filesystem onto a new, empty file (the driver's is `mkfs.ext4`). */
export type ProfileFormatter = (file: string) => Promise<void>;

/** The slot's profile, made now (sparse, `sizeMib`, formatted) unless one is there already. */
export async function ensureProfile(
  root: string,
  slotId: string,
  sizeMib: number,
  format: ProfileFormatter,
  availableBytes?: () => Promise<number>,
): Promise<{ readonly path: string; readonly made: boolean }> {
  const path = profilePathFor(root, slotId);
  if (await present(path)) return { path, made: false };
  // Round H, round I (U5): every profile can fill in. The new one's size, with what each
  // existing profile may still grow by (its size less what it already holds), fits in what an
  // unprivileged writer can still use (`bavail`), which already leaves out what the profiles
  // and every other file on that filesystem hold, and the root-reserved blocks:
  //   new + sum(apparent - allocated) <= available.
  if (availableBytes) {
    let needed = sizeMib * mib;
    for (const entry of await readdir(root))
      if (/^slot-[0-9a-f]{64}\.ext4$/u.test(entry)) {
        const info = await lstat(join(root, entry));
        needed += Math.max(0, info.size - info.blocks * 512);
      }
    if (needed > (await availableBytes()))
      throw new ProfilesFull(
        `A ${sizeMib} MiB profile would leave this host's profiles without room to fill in.`,
      );
  }
  const making = join(
    root,
    `${makingPrefix}${profileFileName(slotId)}-${randomBytes(6).toString("hex")}`,
  );
  try {
    const handle = await open(making, "wx", 0o600);
    try {
      await handle.truncate(sizeMib * mib);
    } finally {
      await handle.close();
    }
    await format(making);
    const written = await open(making, "r+");
    try {
      await written.sync();
    } finally {
      await written.close();
    }
    // `link` never replaces a file that appeared meanwhile; the temporary name goes after.
    await link(making, path);
  } finally {
    await rm(making, { force: true });
  }
  await syncDirectory(root);
  return { path, made: true };
}

/**
 * Overwrites every non-zero 4 KiB block of a regular file in place with zeros and flushes it to
 * storage before unlink, without allocating unallocated holes in sparse profile images. Reads in
 * 1 MiB chunks for throughput, skips all-zero chunks in one check, and coalesces adjacent non-zero
 * 4 KiB blocks into single writes. Symlinks and missing files are skipped (`noFollowFlag()` /
 * `ENOENT`) so nothing outside the target root is ever followed.
 */
async function wipeAllocatedBlocks(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, constants.O_RDWR | noFollowFlag());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "EISDIR") return;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return;
    // Large sparse files with zero allocated blocks hold no data to overwrite.
    if (info.size > wipeChunkBytes && info.blocks === 0) return;
    const chunkSize = Math.min(info.size, wipeChunkBytes);
    const readBuffer = Buffer.allocUnsafe(chunkSize);
    const zeros = Buffer.alloc(chunkSize);
    let wrote = false;
    for (let offset = 0; offset < info.size;) {
      const want = Math.min(chunkSize, info.size - offset);
      const { bytesRead } = await handle.read(readBuffer, 0, want, offset);
      if (bytesRead === 0) break;
      if (!readBuffer.subarray(0, bytesRead).equals(zeros.subarray(0, bytesRead))) {
        let pos = 0;
        while (pos < bytesRead) {
          const blockEnd = Math.min(pos + wipeBlockBytes, bytesRead);
          if (readBuffer.subarray(pos, blockEnd).equals(zeros.subarray(0, blockEnd - pos))) {
            pos = blockEnd;
            continue;
          }
          const runStart = pos;
          pos = blockEnd;
          while (pos < bytesRead) {
            const nextEnd = Math.min(pos + wipeBlockBytes, bytesRead);
            if (readBuffer.subarray(pos, nextEnd).equals(zeros.subarray(0, nextEnd - pos))) break;
            pos = nextEnd;
          }
          const runLength = pos - runStart;
          let written = 0;
          while (written < runLength) {
            const step = await handle.write(
              zeros,
              0,
              runLength - written,
              offset + runStart + written,
            );
            if (step.bytesWritten === 0) throw new Error(`Short write while wiping ${path}.`);
            written += step.bytesWritten;
          }
          wrote = true;
        }
      }
      offset += bytesRead;
    }
    if (wrote) await handle.datasync();
  } finally {
    await handle.close();
  }
}

/**
 * Removes the profile at `path`, which must be directly under `root`; wipes allocated non-zero
 * blocks in place before unlink so deleted profile data does not linger on the shared durable disk.
 */
export async function eraseProfile(root: string, path: string): Promise<void> {
  // Round I, U6: compared as resolved paths (a root named with a trailing slash is the same).
  if (resolve(dirname(path)) !== resolve(root))
    throw new Error(`${path} is not a profile under ${root}.`);
  // A link is removed as a link: nothing outside the root is followed.
  await wipeAllocatedBlocks(path);
  await rm(path, { force: true });
  await syncDirectory(resolve(root));
  if (await present(path)) throw new Error(`The profile ${path} is still there.`);
}

/**
 * Round G, B: removes files a slot named under `root` (its upstream credentials). Each must be
 * a plain file whose directory is inside `root`; one already gone counts as gone. Resolves once
 * every one is seen gone.
 */
export async function eraseFilesUnder(root: string, files: readonly string[]): Promise<void> {
  // Round I, U4: nothing to remove is success, also with no such directory on disk.
  if (files.length === 0) return;
  const base = await realpath(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (base === undefined) return;
  for (const file of files) {
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) continue;
    const directory = await realpath(dirname(file));
    if (
      info.isSymbolicLink() ||
      !info.isFile() ||
      !`${directory}${sep}`.startsWith(`${base}${sep}`)
    )
      throw new Error(`${file} is not a plain file under ${root}.`);
    await wipeAllocatedBlocks(file);
    await rm(file, { force: true });
    await syncDirectory(directory);
    if (await present(file)) throw new Error(`${file} is still there.`);
  }
}

/** Temporary files a make that crashed left behind: never a profile, so always removed. */
export async function sweepUnfinishedProfiles(root: string): Promise<readonly string[]> {
  const entries = await readdir(root).catch(() => [] as string[]);
  const swept = entries.filter((entry) => entry.startsWith(makingPrefix));
  for (const entry of swept) await rm(join(root, entry), { force: true });
  return swept;
}

async function present(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}
