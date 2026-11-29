// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeVisibleAnimation } from "./visible-animation.js";
import { installPageVisibilityAttribute } from "../page-visibility.js";

describe("observeVisibleAnimation and page visibility GPU gating", () => {
  let activeObserver: {
    callback: IntersectionObserverCallback;
    instance: IntersectionObserver;
  } | null = null;
  let disconnectCount = 0;

  beforeEach(() => {
    disconnectCount = 0;
    activeObserver = null;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    vi.stubGlobal(
      "IntersectionObserver",
      class FakeIntersectionObserver {
        constructor(callback: IntersectionObserverCallback) {
          activeObserver = { callback, instance: this as unknown as IntersectionObserver };
        }
        observe() {}
        unobserve() {}
        disconnect() {
          disconnectCount += 1;
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.pageHidden;
  });

  it("pauses off-screen and hidden animations and cleans up observer when last element detaches", () => {
    const el = document.createElement("span");
    const stop = observeVisibleAnimation(el);
    expect(typeof stop).toBe("function");
    expect(el.style.getPropertyValue("--visible-animation-state")).toBe("paused");
    expect(el.style.getPropertyValue("--visible-animation-will-change")).toBe("auto");

    // Enters viewport while page is visible -> running
    activeObserver!.callback(
      [{ target: el, isIntersecting: true } as unknown as IntersectionObserverEntry],
      activeObserver!.instance,
    );
    expect(el.style.getPropertyValue("--visible-animation-state")).toBe("running");
    expect(el.style.getPropertyValue("--visible-animation-will-change")).toBe("transform");

    // Window hides -> paused even while intersecting
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(el.style.getPropertyValue("--visible-animation-state")).toBe("paused");
    expect(el.style.getPropertyValue("--visible-animation-will-change")).toBe("auto");

    // Window visible again -> running
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(el.style.getPropertyValue("--visible-animation-state")).toBe("running");

    // Scrolls off-screen -> paused
    activeObserver!.callback(
      [{ target: el, isIntersecting: false } as unknown as IntersectionObserverEntry],
      activeObserver!.instance,
    );
    expect(el.style.getPropertyValue("--visible-animation-state")).toBe("paused");

    stop?.();
    expect(disconnectCount).toBe(1);
  });

  it("toggles html[data-page-hidden] as document.visibilityState changes", () => {
    const stop = installPageVisibilityAttribute();
    expect(document.documentElement.dataset.pageHidden).toBe("false");

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.dataset.pageHidden).toBe("true");

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.dataset.pageHidden).toBe("false");
    stop();
  });
});
