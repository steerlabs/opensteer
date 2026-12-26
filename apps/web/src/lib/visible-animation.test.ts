// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkingRing } from "../components/workspace/task-mark.js";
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

  it("pauses and resumes offscreen CSS pseudo-element animations via Web Animations API without mutating DOM style", async () => {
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
    document.body.append(el);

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

    // Window hides -> pauses again; an element that is no longer watched but stays resumes.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(anim.pause).toHaveBeenCalledTimes(2);

    stop?.();
    await Promise.resolve();
    expect(anim.play).toHaveBeenCalledTimes(2);
    expect(disconnectCount).toBe(1);
    el.remove();
  });

  it("rests only what would go on for ever, and lets a fade out of view come to its end", () => {
    const moving = (endTime: number) => {
      const animation = {
        effect: { getComputedTiming: () => ({ endTime }) },
        playState: "running",
        pause: () => void (animation.playState = "paused"),
        play: () => void (animation.playState = "running"),
      };
      return animation;
    };
    const light = moving(Infinity);
    const fade = moving(220);
    const words = document.body.appendChild(document.createElement("span"));
    words.getAnimations = () => [light, fade] as unknown as Animation[];
    const stop = observeOffscreenCssAnimation(words);
    activeObserver!.callback(
      [{ target: words, isIntersecting: false } as unknown as IntersectionObserverEntry],
      activeObserver!.instance,
    );
    const outOfView = [light.playState, fade.playState];
    stop?.();
    words.remove();
    expect(outOfView).toEqual(["paused", "running"]);
  });

  describe("when React lets go of the element", () => {
    const see = (target: Element, isIntersecting: boolean) =>
      activeObserver!.callback(
        [{ target, isIntersecting } as unknown as IntersectionObserverEntry],
        activeObserver!.instance,
      );
    /** An element with one endless CSS animation, and what was asked of the page for it. */
    const spinning = (tag = "span") => own(document.createElement(tag));
    function own(element: HTMLElement) {
      const asked: string[] = [];
      let state: AnimationPlayState = "running";
      const animation = {
        get playState() {
          asked.push("playState");
          return state;
        },
        pause: () => void (state = "paused"),
        play: () => void (state = "running"),
      } as unknown as Animation;
      element.getAnimations = () => {
        asked.push("getAnimations");
        return [animation];
      };
      return { asked, element, end: () => void (state = "idle"), state: () => state };
    }
    let container: HTMLElement;
    let root: Root;
    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
    });
    afterEach(async () => {
      await act(async () => root.unmount());
      container.remove();
    });
    const get = (selector: string) => container.querySelector<HTMLElement>(selector)!;

    it("asks nothing of elements that leave, in view or out of it", async () => {
      const seen = spinning();
      const away = spinning();
      container.append(seen.element, away.element);
      const stops = [seen, away].map(({ element }) => observeOffscreenCssAnimation(element));
      see(away.element, false);
      seen.asked.length = away.asked.length = 0;
      for (const stop of stops) stop?.();
      // Taken out after its cleanup, as React does.
      seen.element.remove();
      away.element.remove();
      await Promise.resolve();
      expect([seen.asked, away.asked]).toEqual([[], []]);
      expect(away.state()).toBe("paused");
    });

    it("lets a ring that stays go on once its ref goes, as when it starts to settle", async () => {
      await act(async () => root.render(createElement(WorkingRing)));
      const ring = get(".working-ring");
      const { asked, state } = own(ring);
      see(ring, false);
      expect(state()).toBe("paused");
      asked.length = 0;
      await act(async () => root.render(createElement(WorkingRing, { settling: true })));
      expect(get(".working-ring")).toBe(ring);
      expect(state()).toBe("running");
    });

    it("lets a parent go on when only the child that watched it leaves", async () => {
      const watchParent = (child: HTMLElement | null) =>
        observeOffscreenCssAnimation(child?.parentElement ?? null);
      const view = (live: boolean) =>
        createElement("p", null, "words", live ? createElement("i", { ref: watchParent }) : null);
      const words = spinning("p");
      const create = document.createElement.bind(document);
      const made = vi
        .spyOn(document, "createElement")
        .mockImplementation(((tag: string) =>
          tag === "p" ? words.element : create(tag)) as typeof document.createElement);
      await act(async () => root.render(view(true)));
      made.mockRestore();
      see(words.element, false);
      expect(words.state()).toBe("paused");
      await act(async () => root.render(view(false)));
      expect(words.state()).toBe("running");
    });

    it("does not start an animation its style ended meanwhile", async () => {
      const ring = spinning();
      container.append(ring.element);
      const stop = observeOffscreenCssAnimation(ring.element);
      see(ring.element, false);
      stop?.();
      ring.end();
      await Promise.resolve();
      expect(ring.state()).toBe("idle");
    });

    it("keeps an element watched again in the same commit, and paused while it is out of view", async () => {
      const ring = spinning();
      container.append(ring.element);
      const first = observeOffscreenCssAnimation(ring.element);
      see(ring.element, false);
      first?.();
      ring.element.remove();
      container.append(ring.element);
      const second = observeOffscreenCssAnimation(ring.element);
      await Promise.resolve();
      // Watching starts with the observer's word on where the element is.
      see(ring.element, false);
      expect(ring.state()).toBe("paused");
      see(ring.element, true);
      expect(ring.state()).toBe("running");
      second?.();
      ring.element.remove();
    });

    it.each(["hidden page", "reduced motion"])(
      "keeps the ring right when its ref changes under a %s",
      async (why) => {
        let changed = () => {};
        let still = false;
        vi.stubGlobal("matchMedia", () => ({
          get matches() {
            return still;
          },
          addEventListener: (_: string, listener: () => void) => (changed = listener),
          removeEventListener: () => {},
        }));
        const rest = (value: boolean) => {
          if (why === "reduced motion") {
            still = value;
            changed();
            return;
          }
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value: value ? "hidden" : "visible",
          });
          document.dispatchEvent(new Event("visibilitychange"));
        };
        const ring = spinning();
        container.append(ring.element);
        const first = observeOffscreenCssAnimation(ring.element);
        see(ring.element, true);
        rest(true);
        expect(ring.state()).toBe("paused");
        first?.();
        const second = observeOffscreenCssAnimation(ring.element);
        await Promise.resolve();
        see(ring.element, true);
        expect(ring.state()).toBe("paused");
        rest(false);
        expect(ring.state()).toBe("running");
        second?.();
        ring.element.remove();
      },
    );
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
