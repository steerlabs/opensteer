import { observePageVisibility, pageVisible } from "../page-visibility.js";

interface ObservedAnimation {
  readonly element: HTMLElement | SVGElement;
  intersecting: boolean;
}

const animations = new Map<Element, ObservedAnimation>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;
let stopVisibility: (() => void) | null = null;

function updateAnimation(animation: ObservedAnimation) {
  const running = animation.intersecting && pageVisible() && !reducedMotion?.matches;
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

/**
 * Pauses an element's CSS animation whenever it scrolls out of view, the page/window hides,
 * or reduced motion is enabled — matching T3 Code's `observeVisibleAnimation`.
 *
 * Designed as a React 19 ref callback (returns a cleanup function).
 */
export function observeVisibleAnimation(
  element: HTMLElement | SVGElement | null,
): (() => void) | void {
  if (element === null) return;
  element.style.setProperty("--visible-animation-state", "paused");
  element.style.setProperty("--visible-animation-will-change", "auto");
  if (typeof IntersectionObserver === "undefined") {
    element.style.setProperty("--visible-animation-state", "running");
    return;
  }

  if (observer === null) {
    reducedMotion =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    reducedMotion?.addEventListener("change", updateAnimations);
    stopVisibility = observePageVisibility(updateAnimations);
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const entry of entries) {
        const animation = animations.get(entry.target);
        if (!animation) continue;
        animation.intersecting = entry.isIntersecting;
        updateAnimation(animation);
      }
    });
  }

  const animation: ObservedAnimation = { element, intersecting: false };
  animations.set(element, animation);
  if (typeof observer.observe === "function") observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    if (observer && typeof observer.unobserve === "function") observer.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    if (animations.size === 0) {
      if (observer && typeof observer.disconnect === "function") observer.disconnect();
      observer = null;
      reducedMotion?.removeEventListener("change", updateAnimations);
      reducedMotion = null;
      stopVisibility?.();
      stopVisibility = null;
    }
  };
}
