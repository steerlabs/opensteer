import { mkdir, readdir, readlink, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { TreeCopyReceiver, type TreeCopyReceiverOptions } from "./copying.js";
import { CopyEndedError, CopyNoRoomError, receiveCopy } from "./copy-fetch.js";
import { DiskTooFullError } from "./room.js";

const arrivingFolder = /^\.arriving-arc_[0-9a-f-]{36}$/u;

function absent(error: NodeJS.ErrnoException): null {
  if (error.code === "ENOENT") return null;
  throw error;
}

/**
 * Where Agent home really is, whether it is there yet or not. A link the person made, say to
 * another disk, stays one: whatever puts something beside Agent home, sets it aside or puts it in
 * place does so here. ENOENT when a link leads nowhere: its disk is not connected.
 */
export async function agentHomePlace(folder: string): Promise<string> {
  const there = await realpath(folder).catch(absent);
  if (there !== null) return there;
  const parent = await realpath(dirname(folder)).catch(absent);
  if (parent === null) return resolve(folder);
  const leadsTo = await readlink(folder).catch(absent);
  if (leadsTo === null) return join(parent, basename(folder));
  const target = resolve(parent, leadsTo);
  await realpath(dirname(target));
  return agentHomePlace(target);
}

/** Removes what copies brought, but for the archive that is still wanted. */
export async function clearArrivals(folder: string, wanted?: string): Promise<void> {
  const agentHome = await agentHomePlace(folder).catch(absent);
  if (agentHome === null) return;
  const [parent, home] = [dirname(agentHome), basename(agentHome)];
  for (const name of (await readdir(parent).catch(absent)) ?? [])
    if (
      name.startsWith(home) &&
      arrivingFolder.test(name.slice(home.length)) &&
      name !== `${home}.arriving-${wanted}`
    )
      await rm(join(parent, name), { recursive: true, force: true });
}

/**
 * Where a move's Agent home arrives on this computer while the person still works on the old one:
 * beside the Agent home here, which may still hold an earlier stay's, and on its file system.
 */
export function agentHomeArrival(agentHome: string, archiveId: string) {
  const folder = `${agentHome}.arriving-${archiveId}`;
  if (!arrivingFolder.test(folder.slice(agentHome.length)))
    throw new TypeError("Not an archive's id");
  return {
    folder,
    directories: { "agent-home": join(folder, "tree") },
    stateDirectory: join(folder, "state"),
  };
}

/** Removes what this archive's files brought beside Agent home. */
export async function removeArrival(folder: string, archiveId: string): Promise<void> {
  const agentHome = await agentHomePlace(folder).catch(absent);
  if (agentHome === null) return;
  await rm(agentHomeArrival(agentHome, archiveId).folder, { recursive: true, force: true });
}

/** One copy a move offers, and what opens it. */
export interface OfferedCopy {
  readonly archiveId: string;
  readonly deploymentId: TreeCopyReceiverOptions["deploymentId"];
  readonly name: TreeCopyReceiverOptions["name"];
  readonly url: string;
  /** Base64. */
  readonly dataKey: string;
  readonly downloadToken: string;
  /** The newest migration this computer knows (`copyMigrationHeader`). */
  readonly latestMigration?: string;
}

/**
 * Brings a copy into `folder` until everything of the sealed source is there; run again, it goes on
 * where it stopped. Its answer is an exit status: 0 done, 6 the disk is full, 8 nobody offers it at
 * the source's address now. What has arrived stays then: only whoever knows how the move ended, and
 * that the files live on elsewhere, may give it up.
 */
export async function arrive(
  copy: OfferedCopy,
  place: Pick<TreeCopyReceiverOptions, "directories" | "stateDirectory"> & {
    readonly folder: string;
  },
  signal?: AbortSignal,
): Promise<0 | 6 | 8> {
  const { url, downloadToken, latestMigration, archiveId, deploymentId, name, dataKey } = copy;
  await mkdir(place.folder, { recursive: true, mode: 0o700 });
  const receiver = await TreeCopyReceiver.open({
    archiveId,
    deploymentId,
    name,
    dataKey: Buffer.from(dataKey, "base64"),
    directories: place.directories,
    stateDirectory: place.stateDirectory,
  });
  try {
    await receiveCopy({
      url,
      downloadToken,
      receiver,
      ...(latestMigration ? { latestMigration } : {}),
      ...(signal ? { signal } : {}),
    });
    return 0;
  } catch (error) {
    if (error instanceof CopyNoRoomError || error instanceof DiskTooFullError) return 6;
    if (!(error instanceof CopyEndedError)) throw error;
    // Not one part came: an empty folder tells nobody anything.
    if (receiver.position.part === 0) await rm(place.folder, { recursive: true, force: true });
    return 8;
  }
}

/** Agent home's disk is not connected, or nothing can be put beside it. */
const unreachable = new Set(["ENOENT", "EACCES", "EPERM", "EROFS"]);

/**
 * Brings Agent home beside the one here (`agentHomeArrival`). Its answer is `arrive`'s, or 7: there
 * is no place for it now, as when the disk it is on is not connected.
 */
export async function arriveAgentHome(
  folder: string,
  copy: OfferedCopy,
  signal?: AbortSignal,
): Promise<0 | 6 | 7 | 8> {
  let place: ReturnType<typeof agentHomeArrival>;
  try {
    const agentHome = await agentHomePlace(folder);
    place = agentHomeArrival(agentHome, copy.archiveId);
    await mkdir(place.folder, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (unreachable.has((error as NodeJS.ErrnoException).code ?? "")) return 7;
    throw error;
  }
  return arrive(copy, place, signal);
}
