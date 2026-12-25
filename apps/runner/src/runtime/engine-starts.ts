import { availableParallelism } from "node:os";

/** An engine that is not up by then holds nobody up any longer. */
export const engineStartHoldMs = 30_000;

/**
 * The line in which a computer prepares Runs and starts their AI engines: one per processor at a
 * time, in the order they came. Each takes a processor for seconds. A hundred at once are all late
 * together, and all in memory before the first has done anything.
 */
export class EngineStarts {
  #free: number;
  readonly #waiting = new Set<() => void>();

  constructor(atOnce = availableParallelism()) {
    this.#free = atOnce;
  }

  /** Waits for a place. Call the answer once the Run's engine is up, or the Run is gone. */
  async turn(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.#free > 0) this.#free -= 1;
    else await this.#wait(signal);
    let held = true;
    const up = () => {
      if (!held) return;
      held = false;
      clearTimeout(overdue);
      const [next] = this.#waiting;
      if (next) next();
      else this.#free += 1;
    };
    const overdue = setTimeout(up, engineStartHoldMs);
    overdue.unref();
    return up;
  }

  #wait(signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const leave = () => {
        this.#waiting.delete(next);
        signal.removeEventListener("abort", stopped);
      };
      const next = () => {
        leave();
        resolve();
      };
      const stopped = () => {
        leave();
        reject(signal.reason);
      };
      this.#waiting.add(next);
      signal.addEventListener("abort", stopped, { once: true });
    });
  }
}
