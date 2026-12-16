import { OpensteerError } from "@opensteer/core";
import type { HomeWorkInFlight } from "@opensteer/database";
import type { MainComputerState } from "./main-computer-state.js";

export interface MainComputerSealPorts {
  readonly state: Pick<MainComputerState, "seal" | "unseal">;
  readonly inFlight: () => Promise<HomeWorkInFlight>;
  /** Changes admitted before the seal that have not finished (`SealedHome.running`). */
  readonly commandsRunning?: () => number;
  /**
   * Told right after the seal mark commits (true) and after it is lifted (false), so every way in
   * that asks `SealedHome` sees the seal before the drain counts what got in before it.
   */
  readonly fence?: (sealed: boolean) => void;
  /** Stops one Run the way the person's Stop of a task's current run does. */
  readonly stopRun: (
    run: HomeWorkInFlight["runs"][number],
    idempotencyKey: string,
  ) => Promise<void>;
  /** Settles what cannot be proven stopped as unknown (the adopt step's settlement). */
  readonly settle: () => Promise<void>;
  /** Stops work-starting loops (such as active watches) right after the seal mark commits. */
  readonly stopWork?: () => Promise<void> | void;
  /** Restarts the work-starting loops: what waited goes on. */
  readonly wakeWork: () => void;
  readonly graceMs?: number;
  readonly stopGraceMs?: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Something is still running after the seal settled what it could; the seal is tried again. */
export class SealStillInFlight extends OpensteerError {
  constructor() {
    super({
      code: "conflict",
      message: "Opensteer is still finishing work on this computer. It keeps trying.",
      retryable: true,
    });
    this.name = "SealStillInFlight";
  }
}

function busy(work: HomeWorkInFlight, commandsRunning: number): boolean {
  return (
    commandsRunning > 0 ||
    work.runs.length > 0 ||
    work.runningOccurrences > 0 ||
    work.dispatchedCommands > 0 ||
    work.openOperations > 0 ||
    work.activeDeliveries > 0
  );
}

/**
 * The cooperative pause before a move. Each step is durable before the next: the seal mark closes
 * admission (every work starter reads it, so the loops start nothing more); running Runs get a
 * short bounded time to end on their own, then are stopped as the person's Stop does; what still
 * cannot be proven stopped settles as unknown; and the Home confirms nothing is in flight. Sealing
 * again for the same transfer resumes the same steps. Unsealing reverses only the mark.
 */
export class MainComputerSeal {
  readonly #ports: MainComputerSealPorts;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;

  constructor(ports: MainComputerSealPorts) {
    this.#ports = ports;
    this.#sleep = ports.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = ports.now ?? Date.now;
  }

  // Only the owner can request that existing work be interrupted. The
  // automatic handoff takes its first look before starting a transfer,
  // then checks again with admission closed to catch a late command.
  async seal(
    transferId: string,
    signal?: AbortSignal,
    mode: "drain" | "idle-only" = "drain",
  ): Promise<void | "busy"> {
    signal?.throwIfAborted();
    await this.#ports.state.seal({ transferId, at: new Date(this.#now()) });
    this.#ports.fence?.(true);
    if (mode === "idle-only" && (await this.hasWork())) return "busy";
    await this.#ports.stopWork?.();
    // Leave the seal in place on a race. The source can lift it only
    // when Account acknowledges that no other computer can take over.
    if (mode === "idle-only") {
      signal?.throwIfAborted();
      if (await this.hasWork()) return "busy";
      return;
    }
    if (!(await this.#settledWithin(this.#ports.graceMs ?? 30_000, signal))) {
      signal?.throwIfAborted();
      const { runs } = await this.#ports.inFlight();
      for (const run of runs) {
        signal?.throwIfAborted();
        await this.#ports.stopRun(run, `seal:${transferId}:${run.runId}`);
      }
      if (!(await this.#settledWithin(this.#ports.stopGraceMs ?? 30_000, signal))) {
        signal?.throwIfAborted();
        await this.#ports.settle();
      }
    }
    signal?.throwIfAborted();
    if (await this.hasWork()) throw new SealStillInFlight();
  }

  async hasWork(): Promise<boolean> {
    return busy(await this.#ports.inFlight(), this.#ports.commandsRunning?.() ?? 0);
  }

  /** Only the mark: whatever the seal settled stays settled. */
  async unseal(transferId: string): Promise<void> {
    if (await this.#ports.state.unseal(transferId)) {
      this.#ports.fence?.(false);
      this.#ports.wakeWork();
    }
  }

  async #settledWithin(ms: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = this.#now() + ms;
    for (;;) {
      signal?.throwIfAborted();
      if (!(await this.hasWork())) return true;
      if (this.#now() >= deadline) return false;
      const delay = Math.min(this.#ports.pollMs ?? 1_000, Math.max(deadline - this.#now(), 1));
      await this.#wait(delay, signal);
    }
  }

  async #wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) {
      await this.#sleep(ms);
      return;
    }
    signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([this.#sleep(ms), aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
}
