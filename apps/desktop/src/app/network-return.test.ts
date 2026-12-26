import { afterEach, expect, it, vi } from "vitest";
import { watchNetworkReturn } from "./network-return.js";

afterEach(() => vi.useRealTimers());

it("says so each time the network is back, also when the app started without one", () => {
  vi.useFakeTimers();
  let online = false;
  const returned = vi.fn();
  const stop = watchNetworkReturn(() => online, returned);
  const look = (now: boolean) => {
    online = now;
    vi.advanceTimersToNextTimer();
  };
  look(false);
  expect(returned).toHaveBeenCalledTimes(0);
  look(true);
  look(true);
  expect(returned).toHaveBeenCalledTimes(1);
  look(false);
  look(true);
  expect(returned).toHaveBeenCalledTimes(2);
  stop();
  expect(vi.getTimerCount()).toBe(0);
});
