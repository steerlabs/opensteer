// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useSecondClock } from "./second-clock.js";

const screen = vi.hoisted(() => ({ focused: true, foreground: true }));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => screen.focused }));
vi.mock("../ui/foreground.js", () => ({ useAppForeground: () => screen.foreground }));

function Labels() {
  return (
    <>
      {useSecondClock(true)} / {useSecondClock(true)}
    </>
  );
}

it("shares one tick, sleeps off screen and catches up before the next tick", () => {
  vi.useFakeTimers();
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => act(() => root.render(<Labels />));
  try {
    render();
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.textContent).toBe(`${Date.now()} / ${Date.now()}`);
    screen.focused = false;
    render();
    expect(vi.getTimerCount()).toBe(0);
    screen.foreground = false;
    screen.focused = true;
    render();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(63_251);
    screen.foreground = true;
    render();
    expect(container.textContent).toBe(`${Date.now()} / ${Date.now()}`);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
