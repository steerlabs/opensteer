import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PccClient, PccRefusal } from "./pcc-client.js";
import { workerRecovery } from "./worker-recovery.js";

/**
 * A worker may still write to this computer until PCC says its access is closed. While PCC's agent
 * is away several such closures can be owed at once: each is asked for once the agent is back, by
 * nothing more than its socket being there again, and none is ever taken as done without proof.
 */
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function outage(count: number) {
  const client = new PccClient("test");
  const release = vi
    .spyOn(client, "release")
    .mockResolvedValue({ state: "released", accessClosed: true });
  const list = vi.spyOn(client, "list").mockResolvedValue([]);
  const stop = new AbortController();
  let here = false;
  const recovery = workerRecovery(client, undefined, stop.signal, {
    available: () => here,
    report: undefined,
    event: () => undefined,
    refusal: () => undefined,
  });
  const ids = Array.from({ length: count }, () => randomUUID());
  const proven: string[] = [];
  return {
    ids,
    list,
    proven,
    recovery,
    release,
    asked: () => release.mock.calls.map(([id]) => id),
    owe: () =>
      Promise.all(
        ids.map(async (id) => {
          const { unproven } = await recovery.release(id);
          void unproven!.then(() => proven.push(id));
        }),
      ),
    back: (next = true) => {
      here = next;
    },
    stop: () => stop.abort(),
  };
}

it("closes every worker owed through an outage once its agent is back, each once", async () => {
  const f = outage(12);
  await f.owe();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.asked()).toEqual([]);
  expect(f.proven).toEqual([]);
  f.back();
  // Nothing announces it: within a few seconds of the socket being there, all are closed.
  await vi.advanceTimersByTimeAsync(4_500);
  expect(f.asked().toSorted()).toEqual(f.ids.toSorted());
  expect(f.proven.toSorted()).toEqual(f.ids.toSorted());
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.release).toHaveBeenCalledTimes(f.ids.length);
});

it("keeps asking for the one PCC could not close, and holds no other for it", async () => {
  const f = outage(3);
  const [stuck, ...others] = f.ids;
  let closes = false;
  f.release.mockImplementation(async (id) => {
    if (id === stuck && !closes) throw new PccRefusal("unavailable", false);
    return { state: "released", accessClosed: true };
  });
  await f.owe();
  f.back();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(f.proven.toSorted()).toEqual(others.toSorted());
  // The agent goes and returns: the wait between tries starts afresh.
  await vi.advanceTimersByTimeAsync(300_000);
  f.back(false);
  await vi.advanceTimersByTimeAsync(10_000);
  closes = true;
  f.back();
  await vi.advanceTimersByTimeAsync(4_500);
  expect(f.proven.toSorted()).toEqual(f.ids.toSorted());
});

it("sweeps what an earlier run left once the agent appears, but never this run's own workers", async () => {
  const f = outage(0);
  const [mine, left] = [randomUUID(), randomUUID()];
  f.list.mockResolvedValue([{ id: mine }, { id: left }] as never);
  await f.recovery.sweep(
    () => undefined,
    (id) => id === mine,
  );
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.list).not.toHaveBeenCalled();
  f.back();
  await vi.advanceTimersByTimeAsync(4_500);
  expect(f.asked()).toEqual([left]);
});

it("ends its waiting with the Runner, though closures are still owed", async () => {
  const f = outage(4);
  await f.owe();
  await vi.advanceTimersByTimeAsync(10_000);
  f.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  f.back();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.release).not.toHaveBeenCalled();
  expect(f.proven).toEqual([]);
});
