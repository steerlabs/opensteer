import { RunIdSchema, ThreadIdSchema, type RunId, type ThreadId } from "@opensteer/core";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { delay } from "@opensteer/shared/delay";
import { PccRefusal, releaseTimeoutMs, type PccClient } from "./pcc-client.js";

const socketPollMs = 2000;

export type Release = { unproven?: Promise<void> };
export interface Attempt {
  threadId: ThreadId;
  runId: RunId;
  bindingGeneration: number;
}

export type Hold = (attempt: Attempt, proof: Promise<void>) => void;

export async function forget(marker: string | undefined) {
  if (marker) await rm(marker, { force: true }).catch(() => undefined);
}

// A record lives from before the launch frame until we have proof that the
// worker can no longer write. A restart reattaches the same hold to the run.
export function workerRecovery(
  client: PccClient,
  directory: string | undefined,
  shutdown: AbortSignal,
  {
    available,
    report,
    event,
    refusal,
  }: {
    available: () => boolean;
    report: ((message: string) => void) | undefined;
    event: (id: string, event: string) => void;
    refusal: (id: string, error: unknown) => void;
  },
) {
  async function record(id: string, attempt: Attempt) {
    if (!directory) return undefined;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(
      directory,
      [id, attempt.runId, attempt.bindingGeneration, attempt.threadId].join("."),
    );
    await writeFile(file, "", { mode: 0o600, flag: "wx", flush: true });
    try {
      const dir = await open(directory, "r");
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
      return file;
    } catch (error) {
      await forget(file);
      throw error;
    }
  }

  async function closed(id: string, signal?: AbortSignal) {
    try {
      if ((await client.release(id, signal)).accessClosed !== true) return false;
    } catch (error) {
      refusal(id, error);
      if (!(error instanceof PccRefusal && error.accessClosed)) return false;
    }
    event(id, "closed");
    return true;
  }

  async function release(
    id: string,
    signal = AbortSignal.timeout(releaseTimeoutMs),
  ): Promise<Release> {
    if ((available() || shutdown.aborted) && (await closed(id, signal))) return {};
    event(id, "closure-pending");
    const proof = Promise.withResolvers<void>();
    void retry(async () => {
      if (!(await closed(id))) return false;
      proof.resolve();
      return true;
    });
    return { unproven: proof.promise };
  }

  // Keep checking for the local socket while backing off calls to PCC. A
  // returning agent gets an immediate attempt and a fresh retry schedule.
  async function retry(attempt: () => Promise<boolean>) {
    let backoff = available() ? socketPollMs : 0;
    let remaining = backoff;
    while (!shutdown.aborted) {
      await delay(socketPollMs, shutdown).catch(() => undefined);
      if (!available()) {
        backoff = remaining = 0;
        continue;
      }
      remaining -= socketPollMs;
      if (remaining > 0) continue;
      if (await attempt()) return;
      backoff = backoff ? Math.min(backoff * 2, 60_000) : socketPollMs;
      remaining = backoff;
    }
  }

  async function sweep(hold: Hold, current: (id: string) => boolean) {
    const deadline = AbortSignal.timeout(releaseTimeoutMs);
    const old = new Map<string, Promise<Release>>();
    const recovery: Promise<void>[] = [];

    if (directory) {
      let names: string[] = [];
      try {
        names = readdirSync(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          report?.("Unable to read the Runner's PCC conversation records.");
      }
      for (const name of names) {
        const [id, run, generation, thread, extra] = name.split(".");
        if (!id || !/^[0-9a-f-]{36}$/u.test(id) || !thread || extra !== undefined) continue;
        const marker = join(directory, name);
        const closing = old.get(id) ?? release(id, deadline);
        old.set(id, closing);
        recovery.push(
          closing.then(async ({ unproven }) => {
            if (!unproven) return forget(marker);
            const proof = unproven.then(() => forget(marker));
            const runId = RunIdSchema.safeParse(run);
            const threadId = ThreadIdSchema.safeParse(thread);
            const bindingGeneration = Number(generation);
            if (
              runId.success &&
              threadId.success &&
              Number.isSafeInteger(bindingGeneration) &&
              bindingGeneration > 0
            )
              hold({ runId: runId.data, threadId: threadId.data, bindingGeneration }, proof);
          }),
        );
      }
    }
    const sweepListed = async (signal = AbortSignal.timeout(releaseTimeoutMs)) => {
      try {
        const workers = await client.list(signal);
        await Promise.all(
          workers.map(async ({ id }) => {
            if (!old.has(id) && !current(id)) await release(id, signal);
          }),
        );
        return true;
      } catch (error) {
        refusal("list", error);
        return false;
      }
    };
    // A late agent must not delay attach. Only the initial attempt shares
    // the startup deadline, and a late list must leave this boot's runs alone.
    if (!available() || !(await sweepListed(deadline))) void retry(sweepListed);
    await Promise.all(recovery);
  }

  return { record, release, sweep };
}
