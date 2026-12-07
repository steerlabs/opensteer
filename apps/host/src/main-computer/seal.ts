import { OpensteerError } from "@opensteer/core";
import type { HomeWorkInFlight } from "@opensteer/database";
import type { MainComputerState } from "./main-computer-state.js";

export interface MainComputerSealPorts {
  readonly state: Pick<MainComputerState, "seal" | "unseal">;
  readonly inFlight: () => Promise<HomeWorkInFlight>;
  /** Stops one Run the way the person's Stop of a task's current run does. */
  readonly stopRun: (
    run: HomeWorkInFlight["runs"][number],
    idempotencyKey: string,
  ) => Promise<void>;
  /** Settles what cannot be proven stopped as unknown (the adopt step's settlement). */
  readonly settle: () => Promise<void>;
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

function busy(work: HomeWorkInFlight): boolean {
  return (
    work.runs.length > 0 ||
    work.runningOccurrences > 0 ||
    work.dispatchedCommands > 0 ||
    work.openOperations > 0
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

  async seal(transferId: string): Promise<void> {
    await this.#ports.state.seal({ transferId, at: new Date(this.#now()) });
    if (!(await this.#settledWithin(this.#ports.graceMs ?? 30_000))) {
      const { runs } = await this.#ports.inFlight();
      for (const run of runs) await this.#ports.stopRun(run, `seal:${transferId}:${run.runId}`);
      if (!(await this.#settledWithin(this.#ports.stopGraceMs ?? 30_000)))
        await this.#ports.settle();
    }
    if (busy(await this.#ports.inFlight())) throw new SealStillInFlight();
  }

  /** Only the mark: whatever the seal settled stays settled. */
  async unseal(transferId: string): Promise<void> {
    if (await this.#ports.state.unseal(transferId)) this.#ports.wakeWork();
  }

  async #settledWithin(ms: number): Promise<boolean> {
    const deadline = this.#now() + ms;
    for (;;) {
      if (!busy(await this.#ports.inFlight())) return true;
      if (this.#now() >= deadline) return false;
      await this.#sleep(Math.min(this.#ports.pollMs ?? 1_000, Math.max(deadline - this.#now(), 1)));
    }
  }
}
