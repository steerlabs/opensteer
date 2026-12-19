// @vitest-environment happy-dom

import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useNearViewport } from "./use-near-viewport.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.unstubAllGlobals());

it("loads a screen ahead inside the transcript's own scrollport, and stays loaded", () => {
  let report: IntersectionObserverCallback = () => undefined;
  let options: IntersectionObserverInit | undefined;
  const disconnect = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        report = callback;
        options = init;
      }
      observe = vi.fn();
      disconnect = disconnect;
    },
  );
  function Row() {
    const row = useRef<HTMLDivElement>(null);
    return <div ref={row}>{useNearViewport(row) ? "near" : "far"}</div>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Row />));
  // The window's margin never reaches into a nested scroller; `scrollMargin` does.
  expect(options).toEqual({ rootMargin: "100% 0px", scrollMargin: "100% 0px" });
  const intersects = (isIntersecting: boolean) =>
    act(() =>
      report([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver),
    );
  intersects(false);
  expect(container.textContent).toBe("far");
  intersects(true);
  expect(container.textContent).toBe("near");
  expect(disconnect).toHaveBeenCalled();
  act(() => root.unmount());
});
