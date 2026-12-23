import { createId } from "@opensteer/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComputerWakes, type ComputerWakesOptions } from "./computer-wakes.js";

const runnerId = createId("runner");
const ownerId = createId("user");

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function sleeping() {
  const state = { asleep: true, here: false };
  /** Account's yes, asked again for as long as anybody waits. */
  const ask = vi.fn<ComputerWakesOptions["ask"]>(async (_runner, _owner, until) => {
    await new Promise((resolve) => until.addEventListener("abort", resolve, { once: true }));
    return "accepted";
  });
  const wakes = new ComputerWakes({
    runners: { wakesForWork: () => state.asleep },
    ask,
    name: async () => "Ubuntu",
    timeoutMs: 10_000,
  });
  const wait = (here = () => state.here, signal = new AbortController().signal) => {
    const waiting = wakes.wake({ runnerId, ownerId, here, signal });
    waiting.catch(() => undefined);
    return waiting;
  };
  return { ask, state, wait, wakes };
}

it("asks once for everyone who waits, each until it is there as they need it", async () => {
  const { ask, state, wait, wakes } = sleeping();
  const [connected, served] = [{ value: false }, { value: false }];
  const first = wait(() => connected.value);
  const second = wait(() => served.value);
  await vi.advanceTimersByTimeAsync(1_000);
  // Connected again: no longer asleep, and still on its way up for who comes now.
  state.asleep = false;
  expect(wakes.wakes(runnerId)).toBe(true);
  connected.value = true;
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(first).resolves.toBeNull();
  // The other still waits for what it needs there.
  await vi.advanceTimersByTimeAsync(2_000);
  served.value = true;
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(second).resolves.toBeNull();
  expect(ask).toHaveBeenCalledOnce();
  expect(ask.mock.calls[0]![2].aborted).toBe(true);
  expect(wakes.wakes(runnerId)).toBe(false);
  // The next sleep is asked about anew.
  state.asleep = true;
  void wait();
  await vi.advanceTimersByTimeAsync(0);
  expect(ask).toHaveBeenCalledTimes(2);
});

it.each([
  ["accepted", "Ubuntu was asked to wake and is not connected yet. Try again in a minute."],
  ["unconfirmed", "Opensteer could not confirm that Ubuntu is waking. Try again in a minute."],
  ["refused", "Ubuntu was shut down. Only the person can start it."],
] as const)("says what is known of a computer that did not come (%s)", async (answer, sentence) => {
  const { ask, wait, wakes } = sleeping();
  ask.mockResolvedValueOnce(answer);
  const waiting = wait();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(waiting).resolves.toBe(sentence);
  expect(wakes.wakes(runnerId)).toBe(true);
});

it("ends the wait after its time, and with the caller who leaves", async () => {
  const { ask, wait } = sleeping();
  const caller = new AbortController();
  const leaves = wait(undefined, caller.signal);
  const stays = wait();
  await vi.advanceTimersByTimeAsync(5_000);
  caller.abort();
  await expect(leaves).rejects.toMatchObject({ name: "AbortError" });
  expect(ask.mock.calls[0]![2].aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(6_000);
  await expect(stays).resolves.toContain("not connected yet");
  expect(ask).toHaveBeenCalledOnce();
});
