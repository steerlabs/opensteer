/**
 * One Home runs the plugin host on a data directory. The Home holds `host.lock` (the same
 * process-bound lock the engine holds on its own directory) from its first start of the host until
 * it closes, so a second Home on the directory never starts a second workerd over the same
 * Durable Object storage. `host.pid` names the workerd a Home started; a Home that died without
 * stopping it leaves that process running, and the next holder of the lock ends it.
 */
import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import {
  replacePrivateFileAtomically,
  securePrivateDirectory,
} from "@opensteer/shared/atomicPrivateFile";
import { isNodeError } from "@opensteer/shared/nodeError";
import { stopProcessGroup } from "@opensteer/shared/processGroup";
import { z } from "zod";
import { takeExclusiveLock } from "../engine-ownership.js";
import type { EngineProcess } from "../engine-process.js";

/** The workerd a Home started: where it ran, and the configuration only it was started with. */
export type HostProcessRecord = EngineProcess & { readonly config: string };

const record = z.object({
  pid: z.int().positive(),
  launchId: z.string().min(1),
  namespace: z.string().min(1),
  machineId: z.string().min(1).optional(),
  config: z.string().min(1),
});

const pollMs = 100;

function parseRecord(text: string) {
  try {
    return record.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** The command line of a live process, where this platform lets the Home read it. */
async function commandLine(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === "linux")
      return (await readFile(`/proc/${pid}/cmdline`, "utf8")).replaceAll("\0", " ");
    if (process.platform === "darwin")
      return (
        await promisify(execFile)("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)], {
          timeout: 5_000,
        })
      ).stdout;
  } catch {
    return undefined;
  }
  return undefined;
}

function groupAlive(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // EPERM: a process in the group belongs to someone else, so it is not a workerd of ours.
    if (isNodeError(error) && (error.code === "ESRCH" || error.code === "EPERM")) return false;
    throw error;
  }
}

export class HostDirectory {
  readonly #directory: string;
  readonly #lockFile: string;
  readonly #recordFile: string;
  #lock: DatabaseSync | undefined;

  constructor(directory: string) {
    this.#directory = directory;
    this.#lockFile = join(directory, "host.lock");
    this.#recordFile = join(directory, "host.pid");
  }

  get held(): boolean {
    return this.#lock !== undefined;
  }

  /**
   * Takes the directory for this Home, waiting up to `waitMs` for a Home that is still shutting
   * down. False when another Home keeps it.
   */
  async hold(waitMs: number): Promise<boolean> {
    const deadline = performance.now() + waitMs;
    await securePrivateDirectory(this.#directory);
    while (this.#lock === undefined) {
      this.#lock = takeExclusiveLock(this.#lockFile);
      if (this.#lock !== undefined) break;
      if (performance.now() >= deadline) return false;
      await delay(pollMs);
    }
    return true;
  }

  release(): void {
    this.#lock?.close();
    this.#lock = undefined;
  }

  async record(process: HostProcessRecord): Promise<void> {
    await replacePrivateFileAtomically(this.#recordFile, `${JSON.stringify(process)}\n`);
  }

  async forget(): Promise<void> {
    await rm(this.#recordFile, { force: true });
  }

  /**
   * Ends a workerd a previous holder started and left running. Only the lock's holder may: it
   * proves no Home runs it now. The process must be in this boot and process namespace, still
   * lead its group, and carry this directory's configuration on its command line, so a reused
   * pid is never signalled.
   */
  async clearOrphan(namespace: string | null, machineId: string | null): Promise<void> {
    if (!this.held) throw new Error("Only the plugin host directory's holder may clear it");
    const text = await readFile(this.#recordFile, "utf8").catch((error: unknown) => {
      if (isNodeError(error) && error.code === "ENOENT") return undefined;
      throw error;
    });
    const left = text === undefined ? undefined : parseRecord(text);
    if (
      left &&
      namespace !== null &&
      left.namespace === namespace &&
      (!left.machineId || !machineId || left.machineId === machineId) &&
      groupAlive(left.pid) &&
      (await commandLine(left.pid))?.includes(left.config)
    )
      await stopProcessGroup(left.pid, { graceMs: 2_000 });
    await this.forget();
  }
}
