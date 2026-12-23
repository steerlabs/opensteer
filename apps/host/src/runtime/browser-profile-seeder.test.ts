import { describe, expect, it, vi } from "vitest";
import { BrowserProfileSeeder } from "./browser-profile-seeder.js";

describe("BrowserProfileSeeder", () => {
  it("leaves managed Homes and hosts without a configured default alone", () => {
    const options = { seed: vi.fn(), onError: vi.fn() };
    expect(BrowserProfileSeeder.forHome("Personal", true, options)).toBeUndefined();
    expect(BrowserProfileSeeder.forHome(undefined, false, options)).toBeUndefined();
    expect(options.seed).not.toHaveBeenCalled();
  });

  it("rechecks a wake during startup, then stops once the Home settles", async () => {
    const first = Promise.withResolvers<"waiting">();
    const seed = vi
      .fn(async (_name: string) => "settled" as "settled" | "waiting")
      .mockReturnValueOnce(first.promise);
    const seeder = BrowserProfileSeeder.forHome("Personal", false, { seed, onError: vi.fn() })!;
    seeder.wake();
    seeder.wake();
    seeder.wake();
    expect(seed).toHaveBeenCalledExactlyOnceWith("Personal");
    first.resolve("waiting");
    await seeder.idle();
    expect(seeder.settled).toBe(true);
    seeder.wake();
    await seeder.close();
    expect(seed).toHaveBeenCalledTimes(2);
  });

  it("backs off on failure and cancels retries on close", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const seed = vi.fn().mockRejectedValue(new Error("unavailable"));
    const seeder = new BrowserProfileSeeder("Personal", { seed, onError });
    try {
      seeder.wake();
      await seeder.idle();
      expect(onError).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(5000);
      expect(seed).toHaveBeenCalledTimes(2);
      await seeder.close();
      seeder.wake();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(seed).toHaveBeenCalledTimes(2);
    } finally {
      await seeder.close();
      vi.useRealTimers();
    }
  });
});
