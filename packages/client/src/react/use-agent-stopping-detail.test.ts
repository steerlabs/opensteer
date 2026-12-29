// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useAgentStoppingDetail } from "./use-agent-stopping-detail.js";

it("changes only the explanation two minutes from the Stop and clears it on proof", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const stoppedAt = new Date().toISOString();
  const slot = document.createElement("div");
  const root = createRoot(slot);
  function Page({ stopPending }: { stopPending: boolean }) {
    return useAgentStoppingDetail({ stoppedAt, stopPending });
  }
  const show = (stopPending: boolean) =>
    act(() => root.render(createElement(Page, { stopPending })));
  const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  try {
    advance(40_000);
    show(true);
    expect(vi.getTimerCount()).toBe(1);
    advance(79_999);
    expect(slot.textContent).toBe(
      "It can’t start anything new. What it already began is still ending.",
    );
    advance(2);
    const waiting =
      "It can’t start anything new. Opensteer hasn’t heard yet that everything it began has ended.";
    expect(slot.textContent).toBe(waiting);
    expect(vi.getTimerCount()).toBe(0);
    act(() => root.render(null));
    advance(300_000);
    show(true);
    expect(slot.textContent).toBe(waiting);
    expect(vi.getTimerCount()).toBe(0);
    show(false);
    expect(slot.textContent).toBe("");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
