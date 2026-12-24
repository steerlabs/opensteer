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
    const unsubscribe = vi.fn();
    let wake: () => void;
    const read = vi
      .fn(async () => "done")
      .mockImplementationOnce(async () => {
        wake();
        wake();
        return "pending";
      });
    const result = await readUntilSettled({
      waitMs: 1000,
      subscribe: (callback) => {
        wake = callback;
        return unsubscribe;
      },
      read,
      pending,
    });
    expect(result).toBe("done");
    expect(read).toHaveBeenCalledTimes(2);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("reads at the start and at the deadline of a wait in which nothing changes", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => "pending");
    const result = readUntilSettled({ waitMs: 25_000, subscribe: () => () => {}, read, pending });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe("pending");
    expect(read).toHaveBeenCalledTimes(2);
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
