// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { onEachSecond } from "./second-clock.js";

it("shares a single tick and wakes immediately when an occluded desktop window returns", async () => {
  vi.useFakeTimers();
  let show = (_visible: boolean) => {};
  Object.defineProperty(window, "opensteerDesktop", {
    configurable: true,
    value: {
      onLocalVisibilityChanged: (listener: typeof show) => {
        show = listener;
        return () => {};
      },
      getLocalVisibility: async () => true,
    },
  });
  const a = vi.fn();
  const b = vi.fn();
  const stopA = onEachSecond(a);
  const stopB = onEachSecond(b);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(2);
    show(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a).toHaveBeenCalledTimes(2);
    show(true);
    expect(b).toHaveBeenCalledTimes(3);
  } finally {
    stopA();
    stopB();
    Reflect.deleteProperty(window, "opensteerDesktop");
    vi.useRealTimers();
  }
});
