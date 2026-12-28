import { OpensteerError } from "@opensteer/core";
import type { HomeWorkInFlight } from "@opensteer/database";
import type { MainComputerState } from "./main-computer-state.js";

export interface MainComputerSealPorts {
  readonly state: Pick<MainComputerState, "seal" | "unseal">;
  readonly inFlight: () => Promise<HomeWorkInFlight>;
  /** Changes admitted before the seal that have not finished, by name (`SealedHome.holders`). */
  readonly changesRunning?: () => readonly string[];
  /** Renewals of saved sign-ins begun before the seal that have not been saved yet. */
  readonly renewalsUnderWay?: () => Promise<number>;
  /** Managed webhook setup or removal claimed before the seal and still under way. */
  readonly webhookChangesUnderWay?: () => Promise<number>;
  /**
   * Told right after the seal mark commits (true) and after it is lifted (false), so every way in
   * that asks `SealedHome` sees the seal before the drain counts what got in before it.
   */
  readonly fence?: (sealed: boolean) => void;
  /** Stops one Run for this move; asked again for the same one, it stays one stop. */
  readonly stopRun: (run: HomeWorkInFlight["runs"][number], transferId: string) => Promise<void>;
  /** Settles what cannot be proven stopped as unknown (the adopt step's settlement). */
  readonly settle: () => Promise<void>;
  /** Stops work-starting loops (such as active watches) right after the seal mark commits. */
  readonly stopWork?: () => Promise<void> | void;
  /** Ends the plugin app sessions left open, once no work uses them, so the archive has none. */
  readonly endAppSessions?: () => Promise<void>;
  /** Restarts the work-starting loops: what waited goes on. */
  readonly wakeWork: () => void;
  /** How long Runs may take to end on their own: 10 seconds. */
  readonly graceMs?: number;
  readonly stopGraceMs?: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** Something is still running after the seal settled what it could; the seal is tried again. */
export class SealStillInFlight extends OpensteerError {
  constructor(work: readonly string[]) {
    super({
      code: "conflict",
      message: "Opensteer is still finishing work on this computer. It keeps trying.",
      retryable: true,
      // For this Home's log: nobody else can say what holds a seal.
      cause: new Error(`Still under way: ${work.slice(0, 20).join(", ")}`),
    });
    this.name = "SealStillInFlight";
  }
}

/** Everything under way, by name. */
function named(
  work: HomeWorkInFlight,
  changes: readonly string[],
  renewals: number,
  webhookChanges: number,
): readonly string[] {
  return [
    ...work.runs.map(({ runId }) => `run ${runId}`),
    ...(
      [
        ["automation runs", work.runningOccurrences],
        ["dispatched commands", work.dispatchedCommands],
        ["open operations", work.openOperations],
        ["active deliveries", work.activeDeliveries],
        ["sign-in renewals", renewals],
        ["webhook changes", webhookChanges],
      ] as const
    ).flatMap(([what, count]) => (count > 0 ? [`${count} ${what}`] : [])),
    ...changes,
  ];
}

/**
 * The cooperative pause before a move. Each step is durable before the next: the seal mark closes
 * admission (every work starter reads it, so the loops start nothing more); running Runs get a
 * short bounded time to end on their own, then are stopped; what still cannot be proven stopped
 * settles as unknown; the Home confirms nothing is in flight; and the plugin apps still open are
 * closed. Sealing again for the same transfer resumes the same steps. Unsealing reverses only the
 * mark.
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

  async seal(transferId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.#ports.state.seal({ transferId, at: new Date(this.#now()) });
    this.#ports.fence?.(true);
    await this.#ports.stopWork?.();
    if (!(await this.#settledWithin(this.#ports.graceMs ?? 10_000, signal))) {
      signal?.throwIfAborted();
      const { runs } = await this.#ports.inFlight();
      for (const run of runs) {
        signal?.throwIfAborted();
        await this.#ports.stopRun(run, transferId);
      }
      if (!(await this.#settledWithin(this.#ports.stopGraceMs ?? 30_000, signal))) {
        signal?.throwIfAborted();
        await this.#ports.settle();
      }
    }
    signal?.throwIfAborted();
    const work = await this.#underWay();
    if (work.length > 0) throw new SealStillInFlight(work);
    await this.#ports.endAppSessions?.();
  }

  async #underWay(): Promise<readonly string[]> {
    return named(
      await this.#ports.inFlight(),
      this.#ports.changesRunning?.() ?? [],
      (await this.#ports.renewalsUnderWay?.()) ?? 0,
      (await this.#ports.webhookChangesUnderWay?.()) ?? 0,
    );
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
      if ((await this.#underWay()).length === 0) return true;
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
