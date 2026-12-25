import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, open, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { TransferCopyOffer } from "@opensteer/control-plane-protocol/main-computer-completion";
import {
  CopyEndedError,
  CopyNoRoomError,
  TreeCopyReceiver,
  archiveCopyRoots,
  arrivedCopy,
  receiveCopy,
  type ArchiveDirectoryMode,
  type ArchiveTreeRoot,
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
    directories: Object.fromEntries(
      archiveCopyRoots.host.map((root) => [root, join(own, root.replace("/", "-"))]),
    ) as Partial<Record<ArchiveTreeRoot, string>>,
    stateDirectory: join(own, "state"),
  };
}

/** Brings the Home's own files here until all of the sealed source's are; its exit status. */
export async function receiveHostCopy(
  folder: string,
  offer: TransferCopyOffer,
  signal?: AbortSignal,
): Promise<number> {
  const copy = offer.copies.find(({ name }) => name === "host");
  if (!copy) throw new Error("This offer has none of the Home's own files");
  // What an earlier move that ended brought is of no use to this one.
  for (const name of await readdir(folder))
    if (name !== offer.archiveId) await rm(join(folder, name), { recursive: true, force: true });
  const { directories, stateDirectory } = arrival(folder, offer.archiveId);
  await mkdir(dirname(stateDirectory), { recursive: true, mode: 0o700 });
  try {
    await receiveCopy({
      url: copy.url,
      downloadToken: copy.downloadToken,
      receiver: await TreeCopyReceiver.open({
        archiveId: offer.archiveId,
        deploymentId: offer.deploymentId,
        name: "host",
        dataKey: Buffer.from(copy.dataKey, "base64"),
        directories,
        stateDirectory,
      }),
      ...(signal ? { signal } : {}),
    });
    return 0;
  } catch (error) {
    if (error instanceof CopyNoRoomError) return 6;
    if (!(error instanceof CopyEndedError)) throw error;
    await rm(dirname(stateDirectory), { recursive: true, force: true });
    return 5;
  }
}

export interface ArrivedHostCopy {
  /** The folders' own modes, deepest first. */
  readonly directoryModes: readonly ArchiveDirectoryMode[];
  /** Copies one tree to `target`, which must not exist; one the source did not have is empty. */
  copyTree(root: ArchiveTreeRoot, target: string): Promise<void>;
}

/** The Home's own files of this archive's move, all of them, or a refusal. */
export async function arrivedHostCopy(
  folder: string | undefined,
  archiveId: string,
): Promise<ArrivedHostCopy> {
  const from = folder === undefined ? undefined : arrival(folder, archiveId);
  const copy = from && (await arrivedCopy(from));
  if (!copy)
    throw new OpensteerError({
      code: "conflict",
      message: "The files of this move have not all arrived on this computer yet",
    });
  return {
    directoryModes: copy.directoryModes,
    async copyTree(root, target) {
      await mkdir(target, { mode: 0o700 });
      await copyInto(from.directories[root]!, target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" || basename(error.path ?? "") !== root.replace("/", "-"))
          throw error;
      });
    },
  };
}

/** Plain files and folders only, as the Home's own trees hold; every file is on disk afterwards. */
async function copyInto(from: string, to: string): Promise<void> {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) {
      await mkdir(target, { mode: 0o700 });
      await copyInto(source, target);
    } else if (entry.isFile()) {
      await copyFile(source, target, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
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
