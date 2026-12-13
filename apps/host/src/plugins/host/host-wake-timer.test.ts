import { createId } from "@opensteer/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HostWakeTimer } from "./host-wake-timer.js";

beforeEach(() => {
  vi.useFakeTimers({ now: 100_000 });
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(rows: Record<string, number>) {
  const ownerId = createId("user");
  const enabled = new Map(Object.entries(rows));
  const active = (except: readonly string[] = []) =>
    [...enabled].filter(([id]) => !except.includes(id)).sort((a, b) => a[1] - b[1]);
  const warm = vi.fn(async () => {});
  const wake = vi.fn(async (id: string) => {
    enabled.delete(id);
    await timer.reported(id, null, true, false);
    return true;
  });
  const onError = vi.fn();
  const timer: HostWakeTimer = new HostWakeTimer({
    store: {
      nextWakeAt: async (except) => {
        const next = active(except)[0];
        return next ? new Date(next[1]) : null;
      },
      due: async (now, except) =>
        active(except)
          .filter(([, at]) => at <= now.getTime())
          .map(([pluginId, at]) => ({ pluginId, nextWakeAt: new Date(at), ownerId })),
    },
    idle: () => true,
    wake: ({ pluginId }) => wake(pluginId),
    warm,
    onError,
  });
  return { timer, enabled, warm, wake, onError };
}

it("warms once for the earliest wake and replaces it when an earlier report comes in", async () => {
  const { timer, wake, warm, enabled } = setup({ later: 180_000 });
  await timer.start();
  enabled.set("early", 130_000);
  await timer.reported("early", 130_000, false, false);
  expect(timer.nextWakeAt).toBe(130_000);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(warm).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(warm).toHaveBeenCalledOnce();
  expect(wake).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(wake.mock.calls).toEqual([["early"]]);
  expect(timer.nextWakeAt).toBe(180_000);
  await vi.advanceTimersByTimeAsync(50_000);
  expect(wake.mock.calls).toEqual([["early"], ["later"]]);
  expect(timer.nextWakeAt).toBeNull();
});

it("rebuilds after downtime and sends a single wake per overdue plugin", async () => {
  const { timer, wake } = setup({ old: 10, other: 500 });
  await timer.start();
  timer.stop();
  await vi.advanceTimersByTimeAsync(86_400_000);
  expect(wake).not.toHaveBeenCalled();
  await timer.start();
  await vi.advanceTimersByTimeAsync(10);
  expect(wake.mock.calls).toEqual([["old"], ["other"]]);
});

it("rechecks the enabled set and skips switched-off and removed plugins", async () => {
  const { timer, wake, enabled } = setup({ off: 131_000, removed: 131_000, live: 131_000 });
  await timer.start();
  enabled.delete("off");
  enabled.delete("removed");
  await vi.advanceTimersByTimeAsync(31_000);
  expect(wake.mock.calls).toEqual([["live"]]);
});

it("does not retry a denied plugin until that plugin changes", async () => {
  const { timer, wake } = setup({ off: 1 });
  wake.mockResolvedValueOnce(false);
  await timer.start();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(wake).toHaveBeenCalledOnce();
  expect(timer.nextWakeAt).toBeNull();
  await timer.refresh("off");
  await vi.advanceTimersByTimeAsync(1);
  expect(wake).toHaveBeenCalledTimes(2);
});

it("bounds a failing due-now report without delaying another plugin or a future retry", async () => {
  const { timer, wake, enabled } = setup({ bad: 0, good: 102_000 });
  wake.mockImplementation(async (id) => {
    if (id === "good") enabled.delete(id);
    await timer.reported(id, id === "good" ? null : Date.now(), true, id !== "good");
    return true;
  });
  await timer.start();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(wake.mock.calls).toEqual([["bad"], ["good"]]);
  expect(timer.nextWakeAt).toBe(105_000);
  await vi.advanceTimersByTimeAsync(1);
  expect(wake.mock.calls).toEqual([["bad"], ["good"], ["bad"]]);
  enabled.set("bad", 115_000);
  await timer.reported("bad", 115_000, true, true);
  expect(timer.nextWakeAt).toBe(115_000);
});

it("backs off failed delivery and a wake which ended without its report", async () => {
  const { timer, wake, onError } = setup({ bad: 0 });
  wake.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(true);
  await timer.start();
  await vi.advanceTimersByTimeAsync(9_999);
  expect(wake).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledOnce();
  // The second wake's request settled with no report: a failure, not a stuck wake.
  expect(timer.nextWakeAt).toBe(115_000);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(wake).toHaveBeenCalledTimes(3);
});

it("sends no second wake while one is in flight, and Stop leaves no timer behind", async () => {
  const { timer, wake } = setup({ busy: 100_100 });
  const running = Promise.withResolvers<boolean>();
  wake.mockReturnValueOnce(running.promise);
  await timer.start();
  await vi.advanceTimersByTimeAsync(1_000);
  await timer.reported("busy", 100_200, false, false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(wake).toHaveBeenCalledOnce();
  timer.stop();
  running.resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(timer.nextWakeAt).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it("backs off consecutive refused wakes exponentially until a successful report", async () => {
  const { timer, wake } = setup({ bad: 0 });
  wake.mockRejectedValue(new Error("refused"));
  await timer.start();
  await vi.advanceTimersByTimeAsync(1);
  expect(timer.nextWakeAt).toBe(105_000);
  await vi.advanceTimersByTimeAsync(5000);
  expect(timer.nextWakeAt).toBe(115_000);
  await vi.advanceTimersByTimeAsync(10000);
  expect(timer.nextWakeAt).toBe(135_000);
  expect(wake).toHaveBeenCalledTimes(3);
  await timer.reported("bad", null, true, false);
  await vi.advanceTimersByTimeAsync(1);
  expect(timer.nextWakeAt).toBe(Date.now() + 4999);
});
