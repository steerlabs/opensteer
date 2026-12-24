import { afterEach, describe, expect, it, vi } from "vitest";
import { readUntilSettled } from "./request-wait.js";

describe("waiting on a Request", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const pending = (state: string) => state === "pending";

  it("never subscribes on a plain read", async () => {
    const subscribe = vi.fn();
    expect(await readUntilSettled({ subscribe, read: async () => "pending", pending })).toBe(
      "pending",
    );
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("observes settlement during the initial read, coalesces signals and releases listeners", async () => {
    vi.useFakeTimers();
    const unsubscribe = vi.fn();
    let wake: () => void;
    const read = vi
      .fn(async () => "done")
      .mockImplementationOnce(async () => {
        wake();
        wake();
        return "pending";
      });
    const result = readUntilSettled({
      waitMs: 1000,
      subscribe: (callback) => {
        wake = callback;
        return unsubscribe;
      },
      read,
      pending,
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(await result).toBe("done");
    expect(read).toHaveBeenCalledTimes(2);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("reads every 15 seconds and at the deadline of a wait in which nothing changes", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => "pending");
    const result = readUntilSettled({ waitMs: 25_000, subscribe: () => () => {}, read, pending });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe("pending");
    expect(read).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finds an answer whose commit told nobody", async () => {
    vi.useFakeTimers();
    let state = "pending";
    const result = readUntilSettled({
      waitMs: 10 * 60_000,
      subscribe: () => () => {},
      read: async () => state,
      pending,
    });
    await vi.advanceTimersByTimeAsync(1000);
    state = "done";
    await vi.advanceTimersByTimeAsync(14_000);
    expect(await result).toBe("done");
  });

  it("reads at most twice a second while it is woken, and at once after a quiet time", async () => {
    vi.useFakeTimers();
    let wake = () => {};
    let state = "pending";
    const read = vi.fn(async () => state);
    const result = readUntilSettled({
      waitMs: 60_000,
      subscribe: (callback) => {
        wake = callback;
        return () => {};
      },
      read,
      pending,
    });
    for (let commit = 0; commit < 200; commit++) {
      wake();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(20);
    expect(read.mock.calls.length).toBeLessThanOrEqual(21);
    await vi.advanceTimersByTimeAsync(1000);
    state = "done";
    wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe("done");
  });

  it("ends at once when its caller goes away between two reads", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const result = readUntilSettled({
      waitMs: 60_000,
      signal: controller.signal,
      subscribe: (wake) => {
        wake();
        return () => {};
      },
      read: async () => "pending",
      pending,
    });
    const check = expect(result).rejects.toThrow("stopped");
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(new Error("stopped"));
    await vi.advanceTimersByTimeAsync(0);
    await check;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rechecks access on timeout, even if the revocation notification was lost", async () => {
    vi.useFakeTimers();
    const unsubscribe = vi.fn();
    const read = vi.fn(async () => {
      throw new Error("unavailable");
    });
    const result = readUntilSettled({
      waitMs: 1000,
      subscribe: () => unsubscribe,
      pending,
      read: vi.fn(async (): Promise<string> => read()).mockResolvedValueOnce("pending"),
    });
    const check = expect(result).rejects.toThrow("unavailable");
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not claim delivery when the caller was stopped during a read", async () => {
    const controller = new AbortController();
    const unsubscribe = vi.fn();
    const result = readUntilSettled({
      waitMs: 1000,
      signal: controller.signal,
      subscribe: () => unsubscribe,
      pending,
      read: async () => {
        controller.abort(new Error("stopped"));
        return "done";
      },
    });
    await expect(result).rejects.toThrow("stopped");
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
