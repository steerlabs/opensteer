import { lstat, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { syncDirectory } from "@opensteer/shared/privateFiles";
import { desktopDeploymentPaths } from "../app/application-paths.js";

const manifestName = "personal-deployment.v1.json";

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
 */
export class PersonalHomeShelf {
  readonly #dataDirectory: string;
  readonly #agentHome: string;

  constructor(options: { readonly dataDirectory: string; readonly agentHome: string }) {
    this.#dataDirectory = path.resolve(options.dataDirectory);
    this.#agentHome = path.resolve(options.agentHome);
  }

  get manifestPath(): string {
    return path.join(this.#dataDirectory, manifestName);
  }

  /** The Home this Mac keeps now, as its record names it; null when there is none. */
  async current(): Promise<{
    readonly deploymentId: string;
    readonly hostInstanceId: string;
  } | null> {
    let text: string;
    try {
      text = await readFile(this.manifestPath, "utf8");
    } catch (error) {
      if (nodeErrorCode(error) === "ENOENT") return null;
      throw error;
    }
    const value = JSON.parse(text) as { deploymentId?: unknown; hostInstanceId?: unknown };
    if (typeof value.deploymentId !== "string" || typeof value.hostInstanceId !== "string")
      throw new Error("This Mac's Opensteer record can't be read.");
    return { deploymentId: value.deploymentId, hostInstanceId: value.hostInstanceId };
  }

  /** Opensteer moved to another computer: this Mac's copy is kept aside, never started again. */
  async setAsideMoved(home: {
    readonly deploymentId: string;
    readonly hostInstanceId: string;
  }): Promise<void> {
    const label = `.moved-${home.hostInstanceId}`;
    const current = await this.current();
    // The record goes first: once it is gone, nothing on this Mac starts that Home again.
    if (current?.hostInstanceId === home.hostInstanceId)
      await moveAside(this.manifestPath, `${this.manifestPath}${label}`);
    const root = this.#root(home.deploymentId);
    await moveAside(root, `${root}${label}`);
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

  /** Clears the way for the Home made with `hostInstanceId`, for `deploymentId`. */
  async clearForAdoption(deploymentId: string, hostInstanceId: string): Promise<void> {
    const label = `.before-${hostInstanceId}`;
    const current = await this.current();
    if (current?.hostInstanceId === hostInstanceId) {
      // An adoption of this same attempt that didn't finish: it starts over on an empty Home.
      await rm(this.#root(current.deploymentId), { force: true, recursive: true });
      await rm(this.manifestPath, { force: true });
      await syncDirectory(this.#dataDirectory);
      // Each try's Agent home is kept under its own name: an earlier try's is never in the way.
      if (!(await emptyOrAbsent(this.#agentHome)))
        await moveAside(
          this.#agentHome,
          await unused(`${this.#agentHome}.unfinished-${hostInstanceId}`),
        );
      return;
    }
    if (current) await moveAside(this.manifestPath, `${this.manifestPath}${label}`);
    const root = this.#root(deploymentId);
    await moveAside(root, `${root}${label}`);
    if (!(await emptyOrAbsent(this.#agentHome)))
      await moveAside(this.#agentHome, `${this.#agentHome}${label}`);
  }

  /**
   * Sets the Home made with `hostInstanceId` aside, only when this Mac's record still names it,
   * and puts back what was set aside for it. Any other Home is left exactly as it is.
   */
  async parkAdopted(hostInstanceId: string): Promise<void> {
    const label = `.before-${hostInstanceId}`;
    const parked = `.unfinished-${hostInstanceId}`;
    const current = await this.current();
    if (current?.hostInstanceId === hostInstanceId) {
      // The record goes first: once it is gone, nothing on this Mac starts that Home again.
      await moveAside(this.manifestPath, `${this.manifestPath}${parked}`);
      const root = this.#root(current.deploymentId);
      await moveAside(root, `${root}${parked}`);
      if (!(await emptyOrAbsent(this.#agentHome)))
        await moveAside(this.#agentHome, await unused(`${this.#agentHome}${parked}`));
      else await rm(this.#agentHome, { force: true, recursive: true });
    }
    await moveAside(`${this.manifestPath}${label}`, this.manifestPath);
    const deployments = path.join(this.#dataDirectory, "deployments");
    for (const name of await readdir(deployments).catch(() => [] as string[]))
      if (name.endsWith(label))
        await moveAside(
          path.join(deployments, name),
          path.join(deployments, name.slice(0, -label.length)),
        );
    await moveAside(`${this.#agentHome}${label}`, this.#agentHome);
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

/** Renames `source` to `destination` when only the source exists; otherwise does nothing. */
async function moveAside(source: string, destination: string): Promise<void> {
  if (!(await exists(source)) || (await exists(destination))) return;
  await rename(source, destination);
  await syncDirectory(path.dirname(source));
}
