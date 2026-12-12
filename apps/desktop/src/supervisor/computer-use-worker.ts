import {
  ComputerUseCleanupError,
  workerCleanupProblem,
  waitForWorkerDrain,
  workerCleanupTimeoutMs,
  type ComputerUseWorkerDrain,
} from "../computer-use/worker-drain.js";
import type { ComputerUseBridgeHandle } from "../computer-use/computer-use-service.js";

/** The same per-deployment bridge is used by a hosting Runner and by a lent Mac. */
export interface ComputerUseSlotPort {
  startForSlot(
    deploymentId: string,
    owner: { deploymentId: string; hostInstanceId: string; runnerId: string },
  ): Promise<ComputerUseBridgeHandle | null>;
  stopForSlot(deploymentId: string): Promise<void>;
  workerDisconnected?(deploymentId: string): ComputerUseWorkerDrain;
}

/**
 * One Runner lifetime. A slow bridge can finish after Stop reports a timeout.
 * It can never turn an independent process or browser failure into success.
 */
export class ComputerUseWorkerCleanup {
  readonly deploymentId: string;
  readonly withinGrace: Promise<boolean>;
  readonly settled: Promise<boolean>;
  #confirmed: boolean | undefined;
  #deadline: number | undefined;
  #nonBridgeConfirmed: boolean | undefined;

  constructor(
    deploymentId: string,
    drain: ComputerUseWorkerDrain,
    onSettled: (cleanup: ComputerUseWorkerCleanup) => void,
  ) {
    this.deploymentId = deploymentId;
    this.withinGrace = drain.withinGrace.catch(() => false);
    // Publish the receipt before another waiter can replace this worker.
    const complete = (confirmed: boolean) => {
      this.#confirmed = confirmed;
      onSettled(this);
      return confirmed;
    };
    this.settled = drain.settled.then(complete, () => complete(false));
  }

  /** A recovery retry shares the original budget until the exact result arrives. */
  async waitForConfirmation(
    signal: AbortSignal,
    timeoutMs = workerCleanupTimeoutMs,
  ): Promise<void> {
    if (this.#confirmed === true) return;
    if (this.#confirmed === false) throw new ComputerUseCleanupError(workerCleanupProblem);
    const now = performance.now();
    this.#deadline ??= now + timeoutMs;
    await waitForWorkerDrain(this, this.#deadline - now, signal);
  }

  get confirmed(): boolean | undefined {
    return this.#confirmed;
  }

  get nonBridgeConfirmed(): boolean | undefined {
    return this.#nonBridgeConfirmed;
  }

  recordStop(nonBridgeConfirmed: boolean, withinGrace: boolean): boolean {
    this.#nonBridgeConfirmed = (this.#nonBridgeConfirmed ?? true) && nonBridgeConfirmed;
    return this.#nonBridgeConfirmed && (this.#confirmed ?? withinGrace);
  }

  get stopped(): boolean {
    return this.#nonBridgeConfirmed === true && this.#confirmed === true;
  }
}
