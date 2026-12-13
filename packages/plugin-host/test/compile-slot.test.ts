import { expect, it, vi } from "vitest";
import { runBuild } from "../src/worker/compile-slot.ts";
import { limits, type Compiled } from "../src/protocol.ts";

it("a build past the deadline holds its slot until the underlying work settles", async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<Compiled>();
  const first = vi.fn((_signal: AbortSignal) => pending.promise);
  const other = vi.fn(async () => ({ ok: false as const, error: "next build" }));
  const waitUntil = vi.fn();
  try {
    const result = runBuild(first, waitUntil);
    await vi.advanceTimersByTimeAsync(limits.compileMs);
    await expect(result).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("exceeded"),
    });
    await expect(runBuild(other, waitUntil)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("Another plugin"),
    });
    expect(other).not.toHaveBeenCalled();
    expect(first.mock.calls[0]![0].aborted).toBe(true);
    pending.resolve({ ok: false, error: "cancelled" });
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
    await expect(runBuild(other, waitUntil)).resolves.toEqual({ ok: false, error: "next build" });
    expect(other).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
