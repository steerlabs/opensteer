import { createId, OpensteerError, type RunnerId } from "@opensteer/core";
import type { RunnerDisconnectReason } from "@opensteer/orchestration";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TemporaryComputers, temporaryComputerGraceMs } from "./temporary-computers.js";

const temporary = createId("runner");
const persistent = createId("runner");

/**
 * The registry and the database as the Home has them: an arrival moves the Runner's connection
 * generation on, and a removal is refused where it would revoke if the generation it names is
 * no longer the Runner's.
 */
function harness() {
  const online = new Set<RunnerId>();
  const generations = new Map<RunnerId, number>([[temporary, 1]]);
  const removed: RunnerId[] = [];
  const errors: unknown[] = [];
  let failNext: unknown;
  let hold: Promise<void> | undefined;
  let started: (() => void) | undefined;
  const computers = new TemporaryComputers({
    connected: (runnerId) => online.has(runnerId),
    remove: async (runnerId, connectionGeneration) => {
      started?.();
      // Everything the removal awaits before it revokes.
      if (hold) await hold;
      if (failNext !== undefined) {
        const error = failNext;
        failNext = undefined;
        throw error;
      }
      const current = generations.get(runnerId) ?? 0;
      if (current !== connectionGeneration)
        throw new OpensteerError({
          code: "conflict",
          reason: "temporary-computer-returned",
          message: "The temporary computer came back",
          details: { connectionGeneration: current },
        });
      removed.push(runnerId);
    },
    onError: (_runnerId, error) => errors.push(error),
  });
  const generation = (runnerId: RunnerId) => generations.get(runnerId) ?? 0;
  const home = {
    computers,
    removed,
    errors,
    /** Authenticated: the generation moves on and the authenticator reports a temporary one. */
    admit(runnerId: RunnerId, isTemporary = runnerId === temporary) {
      const next = generation(runnerId) + 1;
      generations.set(runnerId, next);
      if (isTemporary) computers.admitted(runnerId, next);
    },
    /** Registered with the registry. */
    register(runnerId: RunnerId) {
      online.add(runnerId);
      computers.connected(runnerId, generation(runnerId));
    },
    connect(runnerId: RunnerId, isTemporary = runnerId === temporary) {
      home.admit(runnerId, isTemporary);
      home.register(runnerId);
    },
    /** The connection of `connectionGeneration` (the newest, unless named) has ended. */
    disconnect(
      runnerId: RunnerId,
      reason: RunnerDisconnectReason = "lost",
      connectionGeneration = generation(runnerId),
    ) {
      online.delete(runnerId);
      computers.disconnected(runnerId, connectionGeneration, reason);
    },
    failNextRemoval(error: unknown) {
      failNext = error;
    },
    /** Holds the next removal before it revokes; resolves once it has started. */
    holdRemoval() {
      let release!: () => void;
      hold = new Promise<void>((resolve) => (release = resolve));
      const reached = new Promise<void>((resolve) => (started = resolve));
      return {
        reached,
        release: () => {
          hold = undefined;
          started = undefined;
          release();
        },
      };
    },
  };
  return home;
}

describe("temporary computers", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps a temporary computer that comes back inside the grace", async () => {
    const home = harness();
    home.connect(temporary);
    home.disconnect(temporary);
    expect(home.computers.pending(temporary)).toBe(true);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs - 1);
    home.connect(temporary);
    expect(home.computers.pending(temporary)).toBe(false);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect(home.removed).toEqual([]);
  });

  it("removes a temporary computer gone past the grace, once", async () => {
    const home = harness();
    home.connect(temporary);
    home.disconnect(temporary);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs - 1);
    expect(home.removed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(home.removed).toEqual([temporary]);
    // Its removal ends the connection as revoked; nothing more is owed.
    home.disconnect(temporary, "revoked");
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect(home.removed).toEqual([temporary]);
  });

  it("abandons a removal under way when the computer comes back before it revokes", async () => {
    const home = harness();
    home.connect(temporary);
    home.disconnect(temporary);
    const removal = home.holdRemoval();
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs);
    await removal.reached;
    // Back at the moment the grace ran out: authenticated and registered while the removal waits.
    home.connect(temporary);
    removal.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(home.removed).toEqual([]);
    expect(home.errors).toEqual([]);
    expect(home.computers.pending(temporary)).toBe(false);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect(home.removed).toEqual([]);
    // Still a temporary computer: gone again, it is removed again.
    home.disconnect(temporary);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs);
    expect(home.removed).toEqual([temporary]);
  });

  it("gives the grace again to one that came back during a removal but never registered", async () => {
    const home = harness();
    home.connect(temporary);
    home.disconnect(temporary);
    const removal = home.holdRemoval();
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs);
    await removal.reached;
    home.admit(temporary);
    removal.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(home.removed).toEqual([]);
    expect(home.errors).toEqual([]);
    expect(home.computers.pending(temporary)).toBe(true);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs);
    expect(home.removed).toEqual([temporary]);
  });

  it("counts the grace from when the computer was first gone even after auth without register", async () => {
    const home = harness();
    home.connect(temporary);
    home.disconnect(temporary);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs / 2);
    // Repeatedly authenticated without ever registering: #known records the admitted generation,
    // so the computer still expires on the first 10-minute deadline instead of extending grace.
    home.admit(temporary);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs / 4);
    home.admit(temporary);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs / 4);
    expect(home.removed).toEqual([temporary]);
    expect(home.computers.pending(temporary)).toBe(false);
    expect(home.errors).toEqual([]);
  });

  it("removes a newly enrolled temporary computer that never registers on the first grace deadline", async () => {
    const home = harness();
    home.admit(temporary);
    expect(home.computers.pending(temporary)).toBe(true);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs - 1);
    expect(home.removed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(home.removed).toEqual([temporary]);
    expect(home.errors).toEqual([]);
  });

  it("arms the grace for one whose superseding connection then fails to register", async () => {
    const home = harness();
    home.connect(temporary);
    // A new connection of the same boot: the old one is superseded before the new one installs.
    const old = 2;
    home.admit(temporary);
    home.disconnect(temporary, "superseded", old);
    expect(home.computers.pending(temporary)).toBe(true);
    // The registration that followed threw: the computer is gone, and the grace runs.
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 2);
    expect(home.removed).toEqual([temporary]);

    // When it registers, the grace is disarmed.
    const other = harness();
    other.connect(temporary);
    other.admit(temporary);
    other.disconnect(temporary, "superseded", old);
    other.register(temporary);
    expect(other.computers.pending(temporary)).toBe(false);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect(other.removed).toEqual([]);
  });

  it("removes one that never comes back after a Host start, the grace counted from start", async () => {
    const home = harness();
    home.computers.start([{ runnerId: temporary, connectionGeneration: 1 }]);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs - 1);
    expect(home.removed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(home.removed).toEqual([temporary]);
  });

  it("keeps one that comes back after a Host start", async () => {
    const home = harness();
    home.computers.start([{ runnerId: temporary, connectionGeneration: 1 }]);
    home.connect(temporary);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect(home.removed).toEqual([]);
  });

  it("never removes a persistent computer, and arms nothing for one", async () => {
    const home = harness();
    home.connect(persistent);
    home.disconnect(persistent);
    expect(home.computers.pending(persistent)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect(home.removed).toEqual([]);
  });

  it("forgets one removed by hand, and leaves a Host shutting down to the next start", async () => {
    const home = harness();
    home.connect(temporary);
    home.disconnect(temporary, "revoked");
    expect(home.computers.pending(temporary)).toBe(false);
    const other = harness();
    other.connect(temporary);
    other.disconnect(temporary, "shutdown");
    expect(other.computers.pending(temporary)).toBe(false);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect([...home.removed, ...other.removed]).toEqual([]);
  });

  it("forgets one removed by hand while it was offline", async () => {
    const home = harness();
    home.connect(temporary);
    home.disconnect(temporary);
    expect(home.computers.pending(temporary)).toBe(true);
    // Its revocation found no connection to end as revoked.
    home.computers.forget(temporary);
    expect(home.computers.pending(temporary)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect(home.removed).toEqual([]);
  });

  it("tries again after a failed removal, and stops for one that is not the Home's", async () => {
    const home = harness();
    home.computers.start([{ runnerId: temporary, connectionGeneration: 1 }]);
    home.failNextRemoval(new Error("database unavailable"));
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs);
    expect(home.errors).toHaveLength(1);
    expect(home.computers.pending(temporary)).toBe(true);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs);
    expect(home.removed).toEqual([temporary]);

    const gone = harness();
    gone.computers.start([{ runnerId: temporary, connectionGeneration: 1 }]);
    gone.failNextRemoval(new OpensteerError({ code: "not_found", message: "Device not found" }));
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs);
    expect(gone.errors).toEqual([]);
    expect(gone.computers.pending(temporary)).toBe(false);
  });

  it("clears every timer when the Host closes", async () => {
    const home = harness();
    home.computers.start([{ runnerId: temporary, connectionGeneration: 1 }]);
    await home.computers.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs * 3);
    expect(home.removed).toEqual([]);
    // Nothing arms after close.
    home.computers.start([{ runnerId: temporary, connectionGeneration: 1 }]);
    home.admit(temporary);
    home.disconnect(temporary);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits, as the Host closes, for a removal under way, and arms nothing after it", async () => {
    const home = harness();
    home.computers.start([{ runnerId: temporary, connectionGeneration: 1 }]);
    home.failNextRemoval(new Error("database unavailable"));
    const removal = home.holdRemoval();
    await vi.advanceTimersByTimeAsync(temporaryComputerGraceMs);
    await removal.reached;
    let closed = false;
    const closing = home.computers.close().then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toBe(false);
    removal.release();
    await closing;
    expect(closed).toBe(true);
    // The failure is reported, and no retry is armed.
    expect(home.errors).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
