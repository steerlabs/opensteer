import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { DesktopBrowserPresentationTarget } from "@opensteer/protocol/desktop";
import { desktopBridge } from "../desktop/desktop-bridge.js";

interface Overlay {
  readonly notify: (ready: boolean) => void;
  release: (() => void) | null;
  ready: boolean;
  open: boolean;
}

const overlays = new Set<Overlay>();
const listeners = new Set<() => void>();
const placementWaiters = new Set<() => void>();
const pointers = new Set<number>();
const stagePointers = new Set<number>();
const pendingReleases = new Set<() => void>();
let observingPointers = false;
let consumeClick = false;

/** True when a pointer event targets the live native browser well behind appView. */
export function isOverNativeBrowserStage(target: EventTarget | null): boolean {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return element?.closest(".browser-stage[data-native]") !== null;
}

function observePointers() {
  if (observingPointers) return;
  observingPointers = true;
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!state.live) return;
      pointers.add(event.pointerId);
      if (isOverNativeBrowserStage(event.target)) stagePointers.add(event.pointerId);
    },
    true,
  );
  const finish = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    stagePointers.delete(event.pointerId);
    if (pointers.size) return;
    requestAnimationFrame(() => {
      for (const release of pendingReleases) release();
      pendingReleases.clear();
      consumeClick = false;
    });
  };
  document.addEventListener("pointerup", finish, true);
  document.addEventListener("pointercancel", finish, true);
  document.addEventListener(
    "click",
    (event) => {
      if (!consumeClick) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      consumeClick = false;
    },
    true,
  );
  window.addEventListener("blur", () => {
    pointers.clear();
    stagePointers.clear();
    consumeClick = false;
    for (const release of pendingReleases) release();
    pendingReleases.clear();
  });
}

let state = { live: false, raised: false, overlayOpen: false };
let pendingPresentations = 0;
let acknowledgedOverlays = 0;

function publish() {
  const raised = state.live && overlays.size > 0;
  const overlayOpen = raised;
  if (state.raised === raised && state.overlayOpen === overlayOpen) return;
  state = { ...state, raised, overlayOpen };
  for (const listener of listeners) listener();
}

function acquire(overlay: Overlay) {
  const bridge = desktopBridge()?.browserPresentation;
  if (!bridge) {
    overlay.ready = true;
    overlay.notify(true);
    return;
  }
  const overlayId = crypto.randomUUID();
  let acknowledged = false;
  let released = false;
  // When no native view is mounted and none is in flight — or another overlay
  // is already acknowledged in front — appView is already above the page.
  const immediate = (!state.live && pendingPresentations === 0) || acknowledgedOverlays > 0;
  if (immediate) {
    overlay.ready = true;
    overlay.notify(true);
  }
  overlay.release = () => {
    if (released) return;
    released = true;
    if (acknowledged) {
      acknowledged = false;
      acknowledgedOverlays = Math.max(0, acknowledgedOverlays - 1);
    }
    void bridge.releaseOverlay({ overlayId }).catch(() => undefined);
  };
  void bridge
    .acquireOverlay({ overlayId })
    .then(() => {
      if (released || !overlay.open) return;
      acknowledged = true;
      acknowledgedOverlays++;
      if (!overlay.ready) {
        overlay.ready = true;
        overlay.notify(true);
      }
    })
    .catch(() => {
      if (!released && overlay.open) {
        overlay.ready = false;
        overlay.notify(false);
      }
    });
}

/** Register pending work before sending present/update, after existing overlay acquisitions. */
export function nativeBrowserPresentationPending(): () => void {
  pendingPresentations++;
  return () => {
    pendingPresentations--;
  };
}

/** One-shot callback invoked when the next native placement arrives (or presentation ends). */
export function onNextNativeBrowserPlacement(callback: () => void): () => void {
  placementWaiters.add(callback);
  return () => {
    placementWaiters.delete(callback);
  };
}

/** Tokens belong to overlays and survive presentation switches and placement revisions. */
export function nativeBrowserPresented(target: DesktopBrowserPresentationTarget | null) {
  const live = target !== null;
  if (live) observePointers();
  else {
    pointers.clear();
    stagePointers.clear();
    consumeClick = false;
    for (const release of pendingReleases) release();
    pendingReleases.clear();
  }
  const raised = live && overlays.size > 0;
  const overlayOpen = raised;
  if (state.live !== live || state.raised !== raised || state.overlayOpen !== overlayOpen) {
    state = { live, raised, overlayOpen };
    document.documentElement.classList.toggle("native-browser-live", live);
    for (const listener of listeners) listener();
  }
  if (placementWaiters.size > 0) {
    const waiters = [...placementWaiters];
    placementWaiters.clear();
    for (const notify of waiters) notify();
  }
}

export function useNativeBrowserLayer() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => state,
  );
}

/** A closing drawer retains its token until its actual exit animations settle. */
export function useNativeBrowserOverlay(
  open = true,
  exitElement?: () => HTMLElement | null,
): boolean {
  const [ready, setReady] = useState(() => !desktopBridge()?.browserPresentation);
  const held = useRef<Overlay | null>(null);
  const release = (overlay: Overlay, animations: readonly Animation[] = []) => {
    overlay.open = false;
    const finish = () => {
      overlays.delete(overlay);
      publish();
      overlay.release?.();
    };
    if (state.live && stagePointers.size) consumeClick = true;
    const afterExit = () => {
      if (state.live && pointers.size) pendingReleases.add(finish);
      else finish();
    };
    if (animations.length)
      void Promise.allSettled(animations.map((animation) => animation.finished)).then(afterExit);
    else afterExit();
  };
  useLayoutEffect(() => {
    if (open && !held.current) {
      const overlay: Overlay = { notify: setReady, release: null, ready: false, open: true };
      held.current = overlay;
      overlays.add(overlay);
      publish();
      acquire(overlay);
    } else if (!open && held.current) {
      const overlay = held.current;
      held.current = null;
      release(overlay, exitElement?.()?.getAnimations() ?? []);
      setReady(false);
    }
  }, [exitElement, open]);
  useLayoutEffect(
    () => () => {
      if (held.current) release(held.current);
      held.current = null;
    },
    [],
  );
  return ready;
}

export function NativeBrowserOverlay({ children }: { readonly children: ReactNode }) {
  const ready = useNativeBrowserOverlay();
  return ready ? children : null;
}
