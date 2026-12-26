import { observePageVisibility, pageVisible } from "../page-visibility.js";

interface ObservedAnimation {
  readonly element: HTMLElement | SVGElement;
  readonly mode: "css-var" | "web-animations";
  intersecting: boolean;
  readonly pausedAnimations: WeakSet<Animation>;
}

const animations = new Map<Element, ObservedAnimation>();
let observer: IntersectionObserver | null = null;
let reducedMotion: MediaQueryList | null = null;
let stopVisibility: (() => void) | null = null;

/**
 * One that ends by itself is let be: it costs nothing afterwards, and paused out of view it would
 * leave what fades in transparent and keep whoever waits for its end waiting.
 */
const endsByItself = (anim: Animation) =>
  Number.isFinite(Number(anim.effect?.getComputedTiming().endTime));

function syncWebAnimations(animation: ObservedAnimation, running: boolean): void {
  if (typeof animation.element.getAnimations !== "function") return;
  for (const anim of animation.element.getAnimations({ subtree: true })) {
    if (running) {
      if (animation.pausedAnimations.has(anim)) {
        animation.pausedAnimations.delete(anim);
        if (anim.playState === "paused") anim.play();
      }
    } else if (anim.playState === "running" && !endsByItself(anim)) {
      animation.pausedAnimations.add(anim);
      anim.pause();
    }
  }
}

function updateAnimation(animation: ObservedAnimation) {
  const running = animation.intersecting && pageVisible() && !reducedMotion?.matches;
  if (animation.mode === "web-animations") {
    syncWebAnimations(animation, running);
    return;
  }
  animation.element.style.setProperty("--visible-animation-state", running ? "running" : "paused");
  animation.element.style.setProperty(
    "--visible-animation-will-change",
    running ? "transform" : "auto",
  );
}

function updateAnimations() {
  for (const animation of animations.values()) updateAnimation(animation);
}

function ensureObserver(): void {
  if (observer !== null) return;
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

function releaseObserverIfIdle(): void {
  if (animations.size !== 0) return;
  if (observer && typeof observer.disconnect === "function") observer.disconnect();
  observer = null;
  reducedMotion?.removeEventListener("change", updateAnimations);
  reducedMotion = null;
  stopVisibility?.();
  stopVisibility = null;
}

/**
 * Pauses an element's CSS animation whenever it scrolls out of view, the page/window hides,
 * or reduced motion is enabled.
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

  ensureObserver();
  const animation: ObservedAnimation = {
    element,
    mode: "css-var",
    intersecting: false,
    pausedAnimations: new WeakSet(),
  };
  animations.set(element, animation);
  if (typeof observer?.observe === "function") observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    if (observer && typeof observer.unobserve === "function") observer.unobserve(element);
    element.style.setProperty("--visible-animation-state", "paused");
    element.style.setProperty("--visible-animation-will-change", "auto");
    releaseObserverIfIdle();
  };
}

/**
 * Pauses endless CSS/pseudo-element animations while off-screen or hidden, through the Web Animations
 * API and without mutating DOM attributes or inline styles. An element has one owner: watched twice at
 * once, it can stay paused.
 *
 * Designed as a React 19 ref callback (returns a cleanup function).
 */
export function observeOffscreenCssAnimation(
  element: HTMLElement | SVGElement | null,
): (() => void) | void {
  if (
    element === null ||
    typeof IntersectionObserver === "undefined" ||
    typeof element.getAnimations !== "function"
  ) {
    return;
  }

  ensureObserver();
  const animation: ObservedAnimation = {
    element,
    mode: "web-animations",
    intersecting: true,
    pausedAnimations: new WeakSet(),
  };
  animations.set(element, animation);
  if (typeof observer?.observe === "function") observer.observe(element);

  return () => {
    if (animations.get(element) !== animation) return;
    animations.delete(element);
    if (observer && typeof observer.unobserve === "function") observer.unobserve(element);
    // React calls this before it takes a leaving element out, when looking up an animation lays the
    // whole page out, once per element. After the commit only an element that stays is looked at.
    queueMicrotask(() => {
      if (element.isConnected) syncWebAnimations(animation, true);
    });
    releaseObserverIfIdle();
  };
}
