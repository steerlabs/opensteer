import { mkdirSync, renameSync, rmdirSync, writeFileSync } from "node:fs";

/** Far longer than any one read or change takes. */
const patienceMs = 10_000;

/**
 * Runs `use` while no other process reads or changes the tab state at `path`: an agent may run
 * several browser programs at once, beside the Host's own tab tools. Browser programs load this
 * file as it is, so it holds nothing Node cannot strip.
 */
export function withTabState<T>(path: string, use: () => T): T {
  const lock = `${path}.lock`;
  const giveUp = Date.now() + patienceMs;
  for (;;)
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Going on without it could lose what the other one does: better no answer than a wrong one.
      if (Date.now() > giveUp)
        throw new Error("The eval's tab state stayed locked", { cause: error });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  try {
    return use();
  } finally {
    rmdirSync(lock);
  }
}

/** Replaces the state in one step, so a reader without the lock never meets half of it. */
export function writeTabState(path: string, state: unknown): void {
  const next = `${path}.${process.pid}`;
  writeFileSync(next, JSON.stringify(state));
  renameSync(next, path);
}
