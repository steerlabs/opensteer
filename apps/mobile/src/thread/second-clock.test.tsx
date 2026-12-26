// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useSecondClock } from "./second-clock.js";

const screen = vi.hoisted(() => ({ above: "", foreground: true }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => !screen.above,
  useRoute: () => ({ key: "conversation" }),
  useNavigationState: (select: (state: object) => unknown) =>
    select({
      index: screen.above ? 1 : 0,
      routes: [
        { key: "conversation", name: "Thread" },
        { key: "cover", name: screen.above },
      ],
    }),
}));
vi.mock("../ui/foreground.js", () => ({
  useAppLifecyclePhase: () => (screen.foreground ? "active" : "background"),
}));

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
    screen.above = "RunningNow";
    render();
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.textContent).toBe(`${Date.now()} / ${Date.now()}`);
    screen.above = "Browser";
    render();
    expect(vi.getTimerCount()).toBe(0);
    screen.foreground = false;
    screen.above = "";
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
