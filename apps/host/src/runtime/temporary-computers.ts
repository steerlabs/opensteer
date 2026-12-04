import { OpensteerError, type RunnerId } from "@opensteer/core";
import type { RunnerDisconnectReason } from "@opensteer/orchestration";

/**
 * How long a temporary computer may be gone before the Home removes it: long enough for a Host
 * restart, a network blip or a Runner restart to come back from.
 */
export const temporaryComputerGraceMs = 10 * 60_000;

/** A temporary computer not yet removed, as the Host start reads it. */
export interface TemporaryComputer {
  readonly runnerId: RunnerId;
  readonly connectionGeneration: number;
}

/**
 * A temporary computer exists only while it is connected. Once its Runner's connection has ended
 * and it has not come back within the grace, the Home removes it exactly as the person removing
 * the device would: its active Runs fail as that removal fails them, the device is detached, and
 * its identity is refused if it ever returns.
 *
 * Kept in memory, from the registry's connections and the Host start's read of its runners. A
 * Home with no temporary computer holds nothing here, arms no timer and runs no statement for it.
 *
 * Whether it is still gone is decided by the removal itself, where it revokes: the removal names
 * the connection generation it saw last, and any arrival since has moved it on, so the removal
 * is refused (`temporary-computer-returned`) and abandoned rather than revoking a live computer.
 */
export class TemporaryComputers {
  readonly #graceMs: number;
  readonly #connected: (runnerId: RunnerId) => boolean;
  readonly #remove: (runnerId: RunnerId, connectionGeneration: number) => Promise<void>;
  readonly #onError: (runnerId: RunnerId, error: unknown) => void;
  /** Each temporary computer not yet removed, with the newest connection generation seen. */
  readonly #known = new Map<RunnerId, number>();
  readonly #timers = new Map<RunnerId, ReturnType<typeof setTimeout>>();
  readonly #removals = new Set<Promise<void>>();
  #closed = false;

  constructor(options: {
    readonly graceMs?: number;
    /** Whether the Runner has a live connection now. */
    readonly connected: (runnerId: RunnerId) => boolean;
    /**
     * Removes the device as the person would, refused with `temporary-computer-returned` if
     * its Runner has arrived since `connectionGeneration`; removing one already removed is not
     * an error.
     */
    readonly remove: (runnerId: RunnerId, connectionGeneration: number) => Promise<void>;
    readonly onError: (runnerId: RunnerId, error: unknown) => void;
  }) {
    this.#graceMs = options.graceMs ?? temporaryComputerGraceMs;
    this.#connected = options.connected;
    this.#remove = options.remove;
    this.#onError = options.onError;
  }

  /** At Host start: each temporary computer not connected is given the grace from now. */
  start(computers: readonly TemporaryComputer[]): void {
    for (const computer of computers) {
      if (this.#closed) return;
      this.#seen(computer.runnerId, computer.connectionGeneration);
      if (!this.#connected(computer.runnerId)) this.#arm(computer.runnerId);
    }
  }

  /**
   * A temporary computer was admitted, enrolling or coming back. Until its connection registers
   * it is not yet here, so the grace runs: a connection that never registers is gone too.
   * Recording the newly persisted connection generation ensures an authenticated-but-unregistered
   * Runner still expires on the first grace deadline unless a newer arrival happens afterwards.
   */
  admitted(runnerId: RunnerId, connectionGeneration: number): void {
    if (this.#closed) return;
    this.#seen(runnerId, connectionGeneration);
    if (!this.#connected(runnerId)) this.#arm(runnerId);
  }

  connected(runnerId: RunnerId, connectionGeneration: number): void {
    if (!this.#known.has(runnerId)) return;
    this.#seen(runnerId, connectionGeneration);
    this.#disarm(runnerId);
  }

  disconnected(
    runnerId: RunnerId,
    connectionGeneration: number,
    reason: RunnerDisconnectReason,
  ): void {
    if (!this.#known.has(runnerId)) return;
    // Removed already, by the person or by this.
    if (reason === "revoked") return this.forget(runnerId);
    this.#seen(runnerId, connectionGeneration);
    // A Host going away leaves the grace to the next start. A connection superseded or replaced
    // is followed by its successor's registration, which disarms this; if that registration
    // fails, the computer is gone and the grace runs.
    if (reason === "shutdown" || this.#closed) return;
    if (this.#connected(runnerId)) return;
    this.#arm(runnerId);
  }

  /** The computer's Runner was revoked, whoever removed it: nothing more is owed. */
  forget(runnerId: RunnerId): void {
    this.#known.delete(runnerId);
    this.#disarm(runnerId);
  }

  /** Whether a removal is waiting for this computer; for tests. */
  pending(runnerId: RunnerId): boolean {
    return this.#timers.has(runnerId);
  }

  /** Arms nothing more and waits for any removal already under way. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#known.clear();
    await Promise.allSettled(this.#removals);
  }

  #seen(runnerId: RunnerId, connectionGeneration: number): void {
    this.#known.set(runnerId, Math.max(this.#known.get(runnerId) ?? 0, connectionGeneration));
  }

  #arm(runnerId: RunnerId): void {
    // The grace counts from when it was first gone, not from the latest word of it.
    if (this.#closed || this.#timers.has(runnerId)) return;
    const timer = setTimeout(() => {
      const removal = this.#expire(runnerId).finally(() => this.#removals.delete(removal));
      this.#removals.add(removal);
    }, this.#graceMs);
    timer.unref?.();
    this.#timers.set(runnerId, timer);
  }

  #disarm(runnerId: RunnerId): void {
    const timer = this.#timers.get(runnerId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.#timers.delete(runnerId);
  }

  async #expire(runnerId: RunnerId): Promise<void> {
    this.#timers.delete(runnerId);
    const generation = this.#known.get(runnerId);
    if (this.#closed || generation === undefined || this.#connected(runnerId)) return;
    try {
      await this.#remove(runnerId, generation);
      this.forget(runnerId);
    } catch (error) {
      if (error instanceof OpensteerError && error.code === "not_found") {
        // Not this Home's to remove (any more): nothing to wait for.
        this.forget(runnerId);
        return;
      }
      if (returned(error)) {
        // It arrived after the grace began. If that connection is here, nothing is owed; if it
        // never registered, it is gone again from that arrival, so the grace starts over.
        const current = error.details?.connectionGeneration;
        if (typeof current === "number" && this.#known.has(runnerId)) this.#seen(runnerId, current);
      } else this.#onError(runnerId, error);
      // Still gone and still here: try again after another grace.
      if (!this.#closed && this.#known.has(runnerId) && !this.#connected(runnerId))
        this.#arm(runnerId);
    }
  }
}

/** The removal's refusal when the Runner has arrived since the generation it named. */
function returned(error: unknown): error is OpensteerError {
  return (
    error instanceof OpensteerError &&
    error.code === "conflict" &&
    error.reason === "temporary-computer-returned"
  );
}
