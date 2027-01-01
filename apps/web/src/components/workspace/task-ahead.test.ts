import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { taskAhead } from "./task-ahead.js";

function client() {
  const reads: string[] = [];
  return { reads, ahead: taskAhead({ prefetchThread: (id) => reads.push(id) }) };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("waits for the pointer to rest and spaces out speculative reads on a slow pass", () => {
  const { ahead, reads } = client();
  ahead.near("one", "mouse");
  expect(reads).toEqual([]);
  vi.advanceTimersByTime(60);
  expect(reads).toEqual(["one"]);
  for (const id of ["two", "three", "four"]) {
    ahead.near(id, "mouse");
    vi.advanceTimersByTime(100);
    ahead.away();
  }
  expect(reads).toEqual(["one"]);
  ahead.near("five", "mouse");
  vi.advanceTimersByTime(200);
  expect(reads).toEqual(["one", "five"]);
});

it("a press starts the read immediately and cancels its hover timer", () => {
  const { ahead, reads } = client();
  ahead.near("one", "mouse");
  ahead.press("one", "mouse");
  expect(reads).toEqual(["one"]);
  vi.advanceTimersByTime(500);
  expect(reads).toEqual(["one"]);
});

it("reads nothing for a pointer that crosses the list, or for touch", () => {
  const { ahead, reads } = client();
  for (const threadId of ["one", "two", "three"]) {
    ahead.near(threadId, "mouse");
    vi.advanceTimersByTime(30);
    ahead.away();
  }
  ahead.near("four", "touch");
  vi.advanceTimersByTime(1_000);
  expect(reads).toEqual([]);
  ahead.press("four", "touch");
  expect(reads).toEqual([]);
});

it("reads nothing ahead on a connection that is paid for by use", () => {
  vi.stubGlobal("navigator", { connection: { saveData: true } });
  try {
    const { ahead, reads } = client();
    ahead.press("one", "mouse");
    expect(reads).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});
