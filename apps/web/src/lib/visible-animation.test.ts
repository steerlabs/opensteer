// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeOffscreenCssAnimation, observeVisibleAnimation } from "./visible-animation.js";
import {
  installPageVisibilityAttribute,
  pageVisible,
  syncPageVisibilityBridge,
} from "../page-visibility.js";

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

  it("pauses and resumes offscreen CSS pseudo-element animations via Web Animations API without mutating DOM style", () => {
    const el = document.createElement("span");
    let playState: AnimationPlayState = "running";
    const anim = {
      get playState() {
        return playState;
      },
      pause: vi.fn(() => {
        playState = "paused";
      }),
      play: vi.fn(() => {
        playState = "running";
      }),
    } as unknown as Animation;
    el.getAnimations = vi.fn(() => [anim]);

    const stop = observeOffscreenCssAnimation(el);
    expect(typeof stop).toBe("function");
    expect(el.getAttribute("style")).toBeNull();

    // Off-screen -> pauses running animation without writing inline styles.
    activeObserver!.callback(
      [{ target: el, isIntersecting: false } as unknown as IntersectionObserverEntry],
      activeObserver!.instance,
    );
    expect(anim.pause).toHaveBeenCalledTimes(1);
    expect(el.getAttribute("style")).toBeNull();

    // Back in view while visible -> resumes animation.
    activeObserver!.callback(
      [{ target: el, isIntersecting: true } as unknown as IntersectionObserverEntry],
      activeObserver!.instance,
    );
    expect(anim.play).toHaveBeenCalledTimes(1);

    // Window hides -> pauses again; detach resumes cleanly.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(anim.pause).toHaveBeenCalledTimes(2);

    stop?.();
    expect(anim.play).toHaveBeenCalledTimes(2);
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

  it("subscribes to a desktop bridge attached after installPageVisibilityAttribute", async () => {
    const stop = installPageVisibilityAttribute();
    expect(pageVisible()).toBe(true);
    expect(document.documentElement.dataset.pageHidden).toBe("false");

    const visibilityListeners: Array<(visible: boolean) => void> = [];
    const unsubscribe = vi.fn();
    Object.defineProperty(window, "opensteerDesktop", {
      configurable: true,
      value: {
        getLocalVisibility: vi.fn(async () => true),
        onLocalVisibilityChanged: vi.fn((listener: (visible: boolean) => void) => {
          visibilityListeners.push(listener);
          return unsubscribe;
        }),
      },
    });
    try {
      syncPageVisibilityBridge();
      await Promise.resolve();
      await Promise.resolve();
      expect(pageVisible()).toBe(true);
      expect(document.documentElement.dataset.pageHidden).toBe("false");

      for (const notify of visibilityListeners) notify(false);
      expect(pageVisible()).toBe(false);
      expect(document.documentElement.dataset.pageHidden).toBe("true");

      for (const notify of visibilityListeners) notify(true);
      expect(pageVisible()).toBe(true);
      expect(document.documentElement.dataset.pageHidden).toBe("false");
    } finally {
      stop();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      delete (window as { opensteerDesktop?: unknown }).opensteerDesktop;
    }
  });
});
