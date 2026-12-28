// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { usePlaceChecks } from "./places-context.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("checks a list of places often for its first minute, and then now and then", async () => {
  vi.useFakeTimers();
  const checkDeployments = vi.fn(async () => undefined);
  const bridge = { checkDeployments };
  const List = () => {
    usePlaceChecks(bridge, true);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<List />));
    expect(checkDeployments).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(checkDeployments).toHaveBeenCalledTimes(13);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(checkDeployments).toHaveBeenCalledTimes(15);
    await act(async () => root.unmount());
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(checkDeployments).toHaveBeenCalledTimes(15);
  } finally {
    vi.useRealTimers();
  }
});
