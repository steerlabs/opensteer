import { copyStoppedDirectory } from "./copy-stopped-directory.js";
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { agentHomePlace } from "@opensteer/deployment-archive";
import {
  readPrivateFileText,
  replacePrivateFileAtomically,
} from "@opensteer/shared/atomicPrivateFile";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { syncDirectory } from "@opensteer/shared/privateFiles";
import {
  desktopConnectSecretsPath,
  desktopDeploymentPaths,
  desktopPersonalAccountLinkSecretsPath,
} from "../app/application-paths.js";

const manifestName = "personal-deployment.v1.json";
const handoffName = "main-computer-handoff.v1.json";

export interface ShelvedHome {
  readonly deploymentId: string;
  readonly hostInstanceId: string;
}

/**
 * Where this Mac's own Opensteer is put when it stops being this Mac's: renamed aside beside
 * where it was, never deleted. Three cases, each a few renames that can be repeated after a crash
 * (a rename happens only while its source exists and its destination doesn't):
 *
 * - Opensteer moved to another computer: its record and folder become `*.moved-<host instance>`.
 * - Opensteer is being adopted here: whatever is in the new Home's way (an older Home's record
 *   and folder, a non-empty Agent home) becomes `*.before-<new host instance>`.
 * - That adoption stopped: the Home it made (record, folder, Agent home) is kept aside as
 *   `*.unfinished-<new host instance>`, and what was set aside for it is put back. Its Host may
 *   have started and written work there, so it is never deleted either.
 *
 * Agent home may be a link, to another disk say. The link stays as the person made it: what it leads
 * to is what is renamed, on its own disk, and an empty folder takes its place there.
 *
 * Which Home a record names decides what starts, so a record is always the first thing set aside
 * and the last thing put back: no record on this Mac ever names a folder that isn't its own.
 */
export class PersonalHomeShelf {
  readonly #dataDirectory: string;
  /** Where this Mac's own Opensteer has its Agent home, or the link that leads there. */
  readonly agentHome: string;
  readonly #discardReplies?: ((path: string) => Promise<void>) | undefined;

  constructor(options: {
    readonly dataDirectory: string;
    readonly agentHome: string;
    readonly discardReplies?: (path: string) => Promise<void>;
  }) {
    this.#discardReplies = options.discardReplies;
    this.#dataDirectory = path.resolve(options.dataDirectory);
    this.agentHome = path.resolve(options.agentHome);
  }

  get manifestPath(): string {
    return path.join(this.#dataDirectory, manifestName);
  }

  /** The Home this Mac keeps now, as its record names it; null when there is none. */
  async current(): Promise<ShelvedHome | null> {
    let text: string;
    try {
      text = await readFile(this.manifestPath, "utf8");
    } catch (error) {
      if (nodeErrorCode(error) === "ENOENT") return null;
      throw error;
    }
    return homeOf(text);
  }

  /**
   * Opensteer moved to another computer: this Mac's copy is kept aside, never started again.
   * Before its record goes, the handoff is written down (`pendingHandoff`): once the record is
   * gone nothing else says this Mac was that Opensteer's main computer, and it still has to carry
   * on as one of its devices.
   */
  async setAsideMoved(home: ShelvedHome): Promise<void> {
    const label = `.moved-${home.hostInstanceId}`;
    const current = await this.current();
    // The record goes first: once it is gone, nothing on this Mac starts that Home again.
    if (current?.hostInstanceId === home.hostInstanceId) {
      await replacePrivateFileAtomically(
        this.#handoffPath,
        JSON.stringify({ deploymentId: home.deploymentId, hostInstanceId: home.hostInstanceId }),
      );
      await moveAside(this.manifestPath, `${this.manifestPath}${label}`);
    }
    const root = this.#root(home.deploymentId);
    await moveAside(root, `${root}${label}`);
    const cache = path.join(this.movedRunnerDirectory(home), "private", "reply-folders");
    await this.#discardReplies?.(cache);
    await rmdir(cache).catch(() => {});
  }

  /** A Home set aside by `setAsideMoved` whose Mac isn't yet that Opensteer's device again. */
  async pendingHandoff(): Promise<ShelvedHome | null> {
    const text = await readPrivateFileText(this.#handoffPath, 4_096, {
      exposed: () => new Error("The record of Opensteer moving away from this Mac is not private."),
      invalid: () => new Error("The record of Opensteer moving away from this Mac can't be read."),
    });
    return text === undefined ? null : homeOf(text);
  }

  /** This Mac carries on as a device of the Home `setAsideMoved` set aside: nothing is pending. */
  async handoffDone(home: ShelvedHome): Promise<void> {
    const pending = await this.pendingHandoff();
    if (pending?.hostInstanceId !== home.hostInstanceId) return;
    await rm(this.#handoffPath, { force: true });
    await syncDirectory(this.#dataDirectory);
  }

  get #handoffPath(): string {
    return path.join(this.#dataDirectory, handoffName);
  }

  /** Where the Runner identity of a Home set aside by `setAsideMoved` is. */
  movedRunnerDirectory(home: {
    readonly deploymentId: string;
    readonly hostInstanceId: string;
  }): string {
    const paths = desktopDeploymentPaths(this.#dataDirectory, home.deploymentId);
    return path.join(
      `${paths.rootDirectory}.moved-${home.hostInstanceId}`,
      path.relative(paths.rootDirectory, paths.runnerDataDirectory),
    );
  }

  /** The Home of `deploymentId` that moved away from here last and is still kept aside, and when. */
  async kept(deploymentId: string): Promise<(ShelvedHome & { readonly movedAt: string }) | null> {
    const label = `${manifestName}.moved-`;
    let newest: (ShelvedHome & { readonly movedAt: string }) | null = null;
    for (const name of await readdir(this.#dataDirectory).catch(() => [] as string[])) {
      if (!name.startsWith(label)) continue;
      const file = path.join(this.#dataDirectory, name);
      const home = await readFile(file, "utf8")
        .then(homeOf)
        .catch(() => null);
      if (home?.deploymentId !== deploymentId) continue;
      if (!(await exists(`${this.#root(deploymentId)}.moved-${home.hostInstanceId}`))) continue;
      // Its record was renamed as it moved away, and is never written again.
      const movedAt = (await stat(file)).ctime.toISOString();
      if (!newest || movedAt > newest.movedAt) newest = { ...home, movedAt };
    }
    return newest;
  }

  /**
   * Makes the Home that goes on as `hostInstanceId` from a copy of `home`, which `setAsideMoved`
   * kept and which stays as it is. Agent home never left this Mac and stays in its place. On the
   * same disk the copy is a clone: it takes no time and no room.
   */
  async copyKept(home: ShelvedHome, hostInstanceId: string): Promise<void> {
    await this.clearForAdoption(home.deploymentId, hostInstanceId, { agentHomeStays: true });
    const root = this.#root(home.deploymentId);
    const label = `.moved-${home.hostInstanceId}`;
    const copying = `${root}.copying-${hostInstanceId}`;
    // The copy is another Host instance, which its first program writes down. What the Account gave
    // the instance before, to be reached from outside or linked, is that one's alone: it was
    // withdrawn when Opensteer moved away, and this one asks for its own.
    const paths = desktopDeploymentPaths(this.#dataDirectory, home.deploymentId);
    const stays = new Set(
      [
        path.join(paths.hostDataDirectory, "host-instance.json"),
        desktopConnectSecretsPath(this.#dataDirectory, home.deploymentId),
        desktopPersonalAccountLinkSecretsPath(this.#dataDirectory, home.deploymentId),
        paths.runtimeDirectory,
        path.join(paths.runnerDataDirectory, "private", "reply-folders"),
      ].map((file) => path.join(`${root}${label}`, path.relative(root, file))),
    );
    await copyStoppedDirectory(`${root}${label}`, root, copying, stays);
    const record = JSON.parse(await readFile(`${this.manifestPath}${label}`, "utf8")) as object;
    await replacePrivateFileAtomically(
      this.manifestPath,
      JSON.stringify({ ...record, hostInstanceId }),
    );
  }

  /** Clears the way for the Home made with `hostInstanceId`, for `deploymentId`. */
  async clearForAdoption(
    deploymentId: string,
    hostInstanceId: string,
    { agentHomeStays = false } = {},
  ): Promise<void> {
    const label = `.before-${hostInstanceId}`;
    // Known first: with its disk away nothing here is touched.
    const agentHome = await agentHomePlace(this.agentHome);
    const current = await this.current();
    if (current?.hostInstanceId === hostInstanceId) {
      // An adoption of this same attempt that didn't finish: it starts over on an empty Home.
      // Only adoption ever opened that folder (while the move's record says it is adopting, no
      // ordinary start opens a Home here: `moveHoldsHome`), so only adoption ever wrote there.
      await rm(this.#root(current.deploymentId), { force: true, recursive: true });
      await rm(this.manifestPath, { force: true });
      await syncDirectory(this.#dataDirectory);
      // Each try's Agent home is kept under its own name: an earlier try's is never in the way.
      if (!agentHomeStays)
        await emptied(agentHome, await unused(`${agentHome}.unfinished-${hostInstanceId}`));
      return;
    }
    if (current) await moveAside(this.manifestPath, `${this.manifestPath}${label}`);
    const root = this.#root(deploymentId);
    await moveAside(root, `${root}${label}`);
    if (!agentHomeStays) await emptied(agentHome, `${agentHome}${label}`);
  }

  /**
   * Sets the Home made with `hostInstanceId` aside, only when this Mac's record names it (or a
   * crash left it part-way aside), and puts back what was set aside for it. Any other Home is
   * left exactly as it is. Repeatable after a crash at any point:
   *
   * 1. Its record is renamed `*.parking-<id>`: nothing starts that Home again, and the name says
   *    which folders are still its own to set aside.
   * 2. Its folder, then its Agent home (which nothing has been put back over yet), are renamed
   *    `*.unfinished-<id>`; then its record is. From here on, nothing of it is touched again.
   * 3. What adoption set aside comes back, every folder first and the record last, each only
   *    into an empty place: the record put back never names a folder that isn't its own.
   *
   * With `agentHomeStays` it was made from what this Mac kept (`copyKept`), around the Agent home here.
   */
  async parkAdopted(hostInstanceId: string, { agentHomeStays = false } = {}): Promise<void> {
    const label = `.before-${hostInstanceId}`;
    const parked = `.unfinished-${hostInstanceId}`;
    const parking = `${this.manifestPath}.parking-${hostInstanceId}`;
    const agentHome = await agentHomePlace(this.agentHome);
    if ((await this.current())?.hostInstanceId === hostInstanceId)
      await moveAside(this.manifestPath, parking);
    if (await exists(parking)) {
      const adopted = homeOf(await readFile(parking, "utf8"));
      const root = this.#root(adopted.deploymentId);
      await moveAside(root, `${root}${parked}`);
      // Each try's Agent home is kept under its own name: an earlier try's is never in the way.
      if (!agentHomeStays) await emptied(agentHome, await unused(`${agentHome}${parked}`));
      await putBack(parking, `${this.manifestPath}${parked}`);
    }
    const deployments = path.join(this.#dataDirectory, "deployments");
    for (const name of await readdir(deployments).catch(() => [] as string[]))
      if (name.endsWith(label))
        await putBack(
          path.join(deployments, name),
          path.join(deployments, name.slice(0, -label.length)),
        );
    await putBack(`${agentHome}${label}`, agentHome);
    await putBack(`${this.manifestPath}${label}`, this.manifestPath);
  }

  #root(deploymentId: string): string {
    return desktopDeploymentPaths(this.#dataDirectory, deploymentId).rootDirectory;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function emptyOrAbsent(directory: string): Promise<boolean> {
  try {
    return (await readdir(directory)).length === 0;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return true;
    throw error;
  }
}

/** `name`, or the first of `name-2`, `name-3`, … that nothing holds yet. */
async function unused(name: string): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    const candidate = attempt === 1 ? name : `${name}-${attempt}`;
    if (!(await exists(candidate))) return candidate;
  }
}

function homeOf(text: string): ShelvedHome {
  const value = JSON.parse(text) as { deploymentId?: unknown; hostInstanceId?: unknown };
  if (typeof value.deploymentId !== "string" || typeof value.hostInstanceId !== "string")
    throw new Error("This Mac's Opensteer record can't be read.");
  return { deploymentId: value.deploymentId, hostInstanceId: value.hostInstanceId };
}

/**
 * Renames `source` back to `destination` when it is still aside. An empty folder in its place
 * (one an adoption made and left empty) gives way; anything else there stops it, so nothing is
 * put back over something else, and the caller tries again later.
 */
async function putBack(source: string, destination: string): Promise<void> {
  if (!(await exists(source))) return;
  if (await exists(destination)) {
    if (!(await emptyDirectory(destination)))
      throw new Error("Something on this Mac is in the way of putting Opensteer back.");
    await rmdir(destination);
  }
  await rename(source, destination);
  await syncDirectory(path.dirname(source));
}

async function emptyDirectory(file: string): Promise<boolean> {
  try {
    return (await readdir(file)).length === 0;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOTDIR") return false;
    throw error;
  }
}

/** Sets a full Agent home aside; an empty one is there in any case, for a link to lead to. */
async function emptied(agentHome: string, aside: string): Promise<void> {
  if (!(await emptyOrAbsent(agentHome))) await moveAside(agentHome, aside);
  await mkdir(agentHome, { recursive: true, mode: 0o700 });
}

/** Renames `source` to `destination` when only the source exists; otherwise does nothing. */
async function moveAside(source: string, destination: string): Promise<void> {
  if (!(await exists(source)) || (await exists(destination))) return;
  await rename(source, destination);
  await syncDirectory(path.dirname(source));
}
