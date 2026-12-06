import { afterEach, expect, test, vi } from "vitest";
import { createScrollActivity } from "./scroll-activity.js";

afterEach(() => vi.useRealTimers());

test("runs after 250ms without scroll ticks, even when another job is still pending", () => {
  vi.useFakeTimers();
  const { noteScrollActivity, whenQuiet } = createScrollActivity();
  const first = vi.fn();
  const second = vi.fn();
  noteScrollActivity();
  whenQuiet(first);
  vi.advanceTimersByTime(200);
  noteScrollActivity();
  whenQuiet(second);
  vi.advanceTimersByTime(249);
  expect(first).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
});

test("a continuous stream of scroll ticks cannot move a quiet request's deadline", () => {
  vi.useFakeTimers();
  const { noteScrollActivity, whenQuiet } = createScrollActivity();
  const done = vi.fn();
  noteScrollActivity();
  whenQuiet(done);
  for (let elapsed = 0; elapsed < 4_900; elapsed += 100) {
    vi.advanceTimersByTime(100);
    noteScrollActivity();
  }
  vi.advanceTimersByTime(99);
  expect(done).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(done).toHaveBeenCalledTimes(1);
});

test("flushes immediately and cancels queued callbacks without running them", () => {
  vi.useFakeTimers();
  const { noteScrollActivity, whenQuiet, flushQuietNow } = createScrollActivity();
  const pending = vi.fn();
  const cancelled = vi.fn();
  noteScrollActivity();
  whenQuiet(pending, { maxDelayMs: 200 })();
  whenQuiet(pending);
  whenQuiet(cancelled)();
  flushQuietNow();
  expect(pending).toHaveBeenCalledTimes(1);
  vi.runAllTimers();
  expect(pending).toHaveBeenCalledTimes(1);
  expect(cancelled).not.toHaveBeenCalled();
});
