import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TransferCopyOffer } from "@opensteer/control-plane-protocol/main-computer-completion";
import {
  archiveCopyRoots,
  arrive,
  arriveAgentHome,
  arrivedCopy,
  copiedDatabaseRoot,
  EntryCount,
  RoomLeft,
  type ArchiveDirectoryMode,
  type ArchiveTreeRoot,
  type CopiedTreeRoot,
} from "@opensteer/deployment-archive";
import { OpensteerError } from "@opensteer/core";
import { noFollowFlag, syncDirectory } from "@opensteer/shared/privateFiles";

/**
 * Where the Home's own files of one archive's move are, in the folder an adopter keeps for what
 * arrives. That folder is no part of the Home: an attempt that failed takes the Home with it, never
 * what arrived.
 */
function arrival(folder: string, archiveId: string) {
  const own = join(resolve(folder), archiveId);
  return {
    folder: own,
    directories: Object.fromEntries(
      [...archiveCopyRoots.host, copiedDatabaseRoot].map((root) => [
        root,
        join(own, root.replace("/", "-")),
      ]),
    ) as Partial<Record<CopiedTreeRoot, string>>,
    stateDirectory: join(own, "state"),
  };
}

/**
 * Brings the Home's own files here until all of the sealed source's are; its answer is `arrive`'s.
 * With `latestMigration`, a source with a newer database than this computer can read ends the move
 * at once. A Mac leaves it out: there the move waits, and goes on once Opensteer is updated.
 */
export async function receiveHostCopy(
  folder: string,
  offer: TransferCopyOffer,
  signal?: AbortSignal,
  latestMigration?: string,
): Promise<number> {
  const copy = offer.copies.find(({ name }) => name === "host");
  if (!copy) throw new Error("This offer has none of the Home's own files");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const status = await arrive(
    { ...offer, ...copy, ...(latestMigration ? { latestMigration } : {}) },
    arrival(folder, offer.archiveId),
    signal,
  );
  // What earlier moves brought that ended stays until this one has everything, or needs their room:
  // then the Opensteer it comes from is at work, with all its files.
  if (status === 0 || status === 6)
    for (const name of await readdir(folder))
      if (name !== offer.archiveId) await rm(join(folder, name), { recursive: true, force: true });
  return status;
}

/**
 * Brings both of a move's copies to a computer that has Agent home itself: the Home's own files as
 * above, and Agent home beside the one here, for the Runner to put in place.
 */
export async function receiveCopies(
  folder: string,
  agentHome: string,
  offer: TransferCopyOffer,
  signal?: AbortSignal,
): Promise<number> {
  const copy = offer.copies.find(({ name }) => name === "agent-home");
  if (!copy) throw new Error("This offer has no Agent home");
  return sideBySide(
    [
      (either) => receiveHostCopy(folder, offer, either),
      (either) => arriveAgentHome(agentHome, { ...offer, ...copy }, either),
    ],
    signal,
  );
}

/** As a Cloud Computer's machines do, a copy that has everything asks again after a moment. */
const askAgainMs = 10_000;

/**
 * Brings copies side by side until each has everything. Its answer is the first that is not 0:
 * where one ends or fails the others stop too, and go on when this is run again.
 *
 * To have everything holds for one pause of the Home they come from. If another copy takes too long
 * for it, everybody there goes on working, and the next pause waits until each has asked again.
 */
export async function sideBySide(
  copies: readonly ((signal: AbortSignal) => Promise<number>)[],
  signal?: AbortSignal,
  wait = (until: AbortSignal) => delay(askAgainMs, undefined, { signal: until }),
): Promise<number> {
  const ended = new AbortController();
  const either = AbortSignal.any([ended.signal, ...(signal ? [signal] : [])]);
  let first: { readonly status: number } | { readonly error: unknown } | undefined;
  const end = (how: NonNullable<typeof first>) => {
    first ??= how;
    ended.abort(new Error("The other copy ended"));
  };
  const done = new Set<unknown>();
  await Promise.all(
    copies.map(async (bring) => {
      try {
        for (;;) {
          const status = await bring(either);
          if (status === 0) done.add(bring);
          if (status !== 0 || done.size === copies.length) return end({ status });
          await wait(either);
          done.delete(bring);
        }
      } catch (error) {
        end({ error });
      }
    }),
  );
  if (first && "error" in first) throw first.error;
  return first?.status ?? 0;
}

export interface ArrivedHostCopy {
  /** The folders' own modes, deepest first. */
  readonly directoryModes: readonly ArchiveDirectoryMode[];
  /** Copies one tree to `target`, which must not exist; one the source did not have is empty. */
  copyTree(root: ArchiveTreeRoot, target: string): Promise<void>;
  /** Where the database is (`restoreDatabaseAhead`), if the source sent it this way. */
  readonly database: string;
}

/** The Home's own files of this archive's move, all of them, or a refusal. */
export async function arrivedHostCopy(
  folder: string | undefined,
  archiveId: string,
  /** The files and folders of all its trees together. */
  count = new EntryCount(),
): Promise<ArrivedHostCopy> {
  const from = folder === undefined ? undefined : arrival(folder, archiveId);
  const copy = from && (await arrivedCopy(from));
  if (!copy)
    throw new OpensteerError({
      code: "conflict",
      message: "The files of this move have not all arrived on this computer yet",
    });
  return {
    // The database's own folder goes nowhere: what is in it is read in.
    directoryModes: copy.directoryModes.filter(
      ({ root }) => (root as CopiedTreeRoot) !== copiedDatabaseRoot,
    ),
    database: from.directories[copiedDatabaseRoot]!,
    async copyTree(root, target) {
      await mkdir(target, { mode: 0o700 });
      await copyInto(from.directories[root]!, target, new RoomLeft(), count).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" || basename(error.path ?? "") !== root.replace("/", "-"))
            throw error;
        },
      );
    },
  };
}

/**
 * Plain files and folders only, as the Home's own trees hold; every file is on disk afterwards. A
 * clone shares the bytes of a file that was on disk when it arrived, so its folder is all that has to
 * be written: a Mac takes several milliseconds for each file it is made to write out.
 */
async function copyInto(
  from: string,
  to: string,
  room: RoomLeft,
  count: EntryCount,
): Promise<void> {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) {
      count.remember(target);
      await room.takeEntry(to);
      await mkdir(target, { mode: 0o700 });
      await copyInto(source, target, room, count);
    } else if (entry.isFile()) {
      count.file(target);
      await room.takeEntry(to);
      if (await cloned(source, target)) continue;
      await room.take((await lstat(source)).size, to);
      await copyFile(source, target, fsConstants.COPYFILE_EXCL);
      const handle = await open(target, fsConstants.O_RDONLY | noFollowFlag());
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else throw new Error(`${source} is neither a file nor a folder`);
  }
  await syncDirectory(to);
}

/** Whether this file system made `target` a clone of `source`; there is no `target` otherwise. */
async function cloned(source: string, target: string): Promise<boolean> {
  try {
    await copyFile(source, target, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    await rm(target, { force: true });
    return false;
  }
}
