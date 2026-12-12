import { describe, expect, it, vi } from "vitest";
import { ComputerUseWorkerCleanup } from "./computer-use-worker.js";

describe("ComputerUseWorkerCleanup", () => {
  it.each([true, false])(
    "retains the other shutdown results (%s) across a late receipt",
    async (otherStops) => {
      const receipt = Promise.withResolvers<boolean>();
      const onSettled = vi.fn((cleanup: ComputerUseWorkerCleanup) => cleanup.stopped);
      const cleanup = new ComputerUseWorkerCleanup(
        "home",
        {
          settled: receipt.promise,
          withinGrace: Promise.resolve(false),
        },
        onSettled,
      );
      expect(cleanup.recordStop(otherStops, await cleanup.withinGrace)).toBe(false);
      expect(cleanup.stopped).toBe(false);

      receipt.resolve(true);
      await cleanup.settled;
      expect(onSettled).toHaveReturnedWith(otherStops);
      expect(cleanup.recordStop(true, false)).toBe(otherStops);
      expect(cleanup.stopped).toBe(otherStops);
    },
  );

  it("keeps an early confirmation until the other components stop", async () => {
    const cleanup = new ComputerUseWorkerCleanup(
      "home",
      {
        settled: Promise.resolve(true),
        withinGrace: Promise.resolve(false),
      },
      vi.fn(),
    );
    await cleanup.settled;
    expect(cleanup.stopped).toBe(false);
    expect(cleanup.recordStop(true, await cleanup.withinGrace)).toBe(true);
    expect(cleanup.stopped).toBe(true);
  });

  it("shares a single 60-second wait across retries and preserves a late receipt", async () => {
    vi.useFakeTimers();
    try {
      const receipt = Promise.withResolvers<boolean>();
      const cleanup = new ComputerUseWorkerCleanup(
        "home",
        {
          settled: receipt.promise,
          withinGrace: Promise.resolve(false),
        },
        vi.fn(),
      );
      const signal = new AbortController().signal;
      const first = expect(cleanup.waitForConfirmation(signal)).rejects.toThrow("still closing");
      await vi.advanceTimersByTimeAsync(59_000);
      const retry = expect(cleanup.waitForConfirmation(signal)).rejects.toThrow("still closing");
      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.all([first, retry]);
      await expect(cleanup.waitForConfirmation(signal)).rejects.toThrow("still closing");
      expect(cleanup.confirmed).toBeUndefined();
      receipt.resolve(true);
      await cleanup.settled;
      await expect(cleanup.waitForConfirmation(signal)).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats rejected shutdown promises as unconfirmed", async () => {
    const cleanup = new ComputerUseWorkerCleanup(
      "home",
      {
        settled: Promise.reject(new Error("connection closed")),
        withinGrace: Promise.reject(new Error("no answer")),
      },
      vi.fn(),
    );
    expect(cleanup.recordStop(true, await cleanup.withinGrace)).toBe(false);
    await expect(cleanup.settled).resolves.toBe(false);
    await expect(cleanup.waitForConfirmation(new AbortController().signal)).rejects.toThrow(
      "did not confirm cleanup",
    );
    expect(cleanup.stopped).toBe(false);
  });
});
