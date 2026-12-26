import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeadlineDrain, retryWithBackoff } from "./deadlineDrain.js";

describe("DeadlineDrain", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retries unfinished work with doubling backoff and resets after a clean pass", async () => {
    const passes: number[] = [];
    const outcomes: (Date | null | typeof retryWithBackoff | Error)[] = [
      new Error("unreachable"),
      retryWithBackoff,
      retryWithBackoff,
      null,
      retryWithBackoff,
    ];
    const errors: unknown[] = [];
    const drain = new DeadlineDrain({
      drain: async () => {
        passes.push(Date.now());
        const outcome = outcomes.shift() ?? null;
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
      onError: (error) => errors.push(error),
    });
    const start = Date.now();
    drain.start();
    await drain.settled();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(passes.map((at) => at - start)).toEqual([0, 5_000, 15_000, 35_000]);
    expect(errors).toHaveLength(1);
    // The clean pass armed nothing; a later wake starts the backoff over at 5 s.
    expect(vi.getTimerCount()).toBe(0);
    drain.wake();
    await drain.settled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(passes).toHaveLength(6);
    await drain.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps the backoff at five minutes", async () => {
    const passes: number[] = [];
    const drain = new DeadlineDrain({
      drain: async () => {
        passes.push(Date.now());
        return retryWithBackoff;
      },
    });
    drain.start();
    await drain.settled();
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5 * 60_000);
    const gaps = passes.slice(1).map((at, index) => at - passes[index]!);
    expect(Math.max(...gaps)).toBe(5 * 60_000);
    await drain.close();
  });

  it("backs off no later than a deadline the pass already knows", async () => {
    const passes: number[] = [];
    let first = true;
    const drain = new DeadlineDrain({
      drain: async () => {
        passes.push(Date.now());
        if (!first) return null;
        first = false;
        return { backoffNoLaterThan: new Date(Date.now() + 2_000) };
      },
    });
    const start = Date.now();
    drain.start();
    await drain.settled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(passes.map((at) => at - start)).toEqual([0, 2_000]);
    await drain.close();
  });

  it("runs again for work that arrives between a pass's read and its arm", async () => {
    let durable: Date | null = null;
    const read = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let passes = 0;
    const drain = new DeadlineDrain({
      drain: async () => {
        passes++;
        const next = durable;
        if (passes === 1) {
          read.resolve();
          await release.promise;
        }
        return next;
      },
    });
    drain.start();
    await read.promise;
    // A commit lands after the pass read "nothing due" but before it arms.
    durable = new Date(Date.now() + 60_000);
    drain.wake();
    release.resolve();
    await drain.settled();
    expect(passes).toBe(2);
    // The second pass armed the new deadline.
    expect(vi.getTimerCount()).toBe(1);
    await drain.close();
  });

  it("resets its backoff on an outside wake, but not on its own retries", async () => {
    const passes: number[] = [];
    const drain = new DeadlineDrain({
      drain: async () => {
        passes.push(Date.now());
        return retryWithBackoff;
      },
    });
    const start = Date.now();
    drain.start();
    await drain.settled();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(10_000);
    // A commit wakes it: the next retry is 5 s again, not 20 s.
    drain.wake();
    await drain.settled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(passes.map((at) => at - start)).toEqual([0, 5_000, 15_000, 15_000, 20_000]);
    await drain.close();
  });

  it("runs within a minute of the computer waking, for a deadline it slept past", async () => {
    const hour = 60 * 60_000;
    const start = Date.now();
    const passes: number[] = [];
    const drain = new DeadlineDrain({
      drain: async () => {
        passes.push(Date.now() - start);
        return passes.length === 1 ? new Date(start + 3 * hour) : null;
      },
    });
    drain.start();
    await drain.settled();
    await vi.advanceTimersByTimeAsync(hour);
    // It only looks at the clock meanwhile.
    expect(passes).toEqual([0]);
    expect(vi.getTimerCount()).toBe(1);
    // Asleep for eight hours: the clock goes on, and no timer runs down.
    vi.setSystemTime(start + 9 * hour);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(passes).toEqual([0, 9 * hour + 60_000]);
    expect(vi.getTimerCount()).toBe(0);
    await drain.close();
  });

  it("runs on time when the clock is set back meanwhile", async () => {
    const start = Date.now();
    let passes = 0;
    const drain = new DeadlineDrain({
      drain: async () => (++passes === 1 ? new Date(start + 150_000) : null),
    });
    drain.start();
    await drain.settled();
    await vi.advanceTimersByTimeAsync(30_000);
    vi.setSystemTime(start - 60 * 60_000);
    await vi.advanceTimersByTimeAsync(119_999);
    expect(passes).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(passes).toBe(2);
    await drain.close();
  });
});
