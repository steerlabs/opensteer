import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { engineStartHoldMs, EngineStarts } from "./engine-starts.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
const settle = () => vi.advanceTimersByTimeAsync(1);

/** A computer that notes who got a place, and gives each one's back when told. */
function computer(atOnce: number) {
  const starts = new EngineStarts(atOnce);
  const up = new Map<string, () => void>();
  const start = async (name: string, signal = new AbortController().signal) => {
    up.set(name, await starts.turn(signal));
  };
  return { start, started: () => [...up.keys()], up: (name: string) => up.get(name)!() };
}

it("starts as many engines at once as told, the others in the order they came", async () => {
  const { start, started, up } = computer(2);
  for (const name of ["a", "b", "c", "d"]) void start(name);
  await settle();
  expect(started()).toEqual(["a", "b"]);
  up("b");
  await settle();
  expect(started()).toEqual(["a", "b", "c"]);
  // An engine that is up says so more than once: it gives back one place.
  up("b");
  await settle();
  expect(started()).toEqual(["a", "b", "c"]);
  up("a");
  up("c");
  await settle();
  expect(started()).toEqual(["a", "b", "c", "d"]);
  // Both places are free again, and no more than both.
  up("d");
  for (const name of ["e", "f", "g"]) void start(name);
  await settle();
  expect(started().slice(4)).toEqual(["e", "f"]);
});

it("lets a Run that is stopped leave the line, and nobody behind it lose a turn", async () => {
  const { start, started, up } = computer(1);
  void start("first");
  const stop = new AbortController();
  const stopped = start("stopped", stop.signal);
  void start("next");
  await settle();
  stop.abort(new Error("The person stopped it"));
  await expect(stopped).rejects.toThrow("The person stopped it");
  await expect(start("late", stop.signal)).rejects.toThrow("The person stopped it");
  up("first");
  await settle();
  expect(started()).toEqual(["first", "next"]);
});

it("does not let an engine that hangs hold up the ones behind it, nor give its place back twice", async () => {
  const { start, started, up } = computer(1);
  for (const name of ["hangs", "next", "last"]) void start(name);
  await settle();
  expect(started()).toEqual(["hangs"]);
  await vi.advanceTimersByTimeAsync(engineStartHoldMs);
  expect(started()).toEqual(["hangs", "next"]);
  up("hangs");
  await settle();
  expect(started()).toEqual(["hangs", "next"]);
});
