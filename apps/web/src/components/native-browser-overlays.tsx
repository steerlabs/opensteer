import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type {
  DesktopBrowserOverlayMode,
  DesktopBrowserPresentationTarget,
  DesktopWindowRect,
} from "@opensteer/protocol/desktop";
import { desktopBridge } from "../desktop/desktop-bridge.js";

export interface NativeBrowserBacking {
  readonly bitmap: ImageBitmap;
  readonly height: number;
  readonly presentationId: string;
  readonly revision: number;
  readonly surfaceId: string;
  readonly width: number;
}

export interface NativeBrowserPlacementInfo {
  readonly bounds?: DesktopWindowRect;
  readonly surfaceId?: string;
}

export interface NativeBrowserOverlayOptions {
  readonly exitElement?: () => HTMLElement | null;
  /**
   * - `"cover"` (default): overlay intersects or captures pointer input over the native browser pane.
   * - `"ambient"`: overlay stays outside the browser pane so `PageStage` remains live and visible;
   *   clicks inside the native browser pane invoke `onOutsidePointer` instead of reaching the webpage.
   * - `null`: defer acquisition until initial layout measurement resolves `"ambient"` vs `"cover"`.
   */
  readonly mode?: DesktopBrowserOverlayMode | null;
  readonly onOutsidePointer?: () => void;
}

interface Overlay {
  readonly overlayId: string;
  readonly notify: (ready: boolean) => void;
  onOutsidePointer: (() => void) | undefined;
  mode: DesktopBrowserOverlayMode;
  acquiredMode: DesktopBrowserOverlayMode | null;
  acquireSent: boolean;
  acknowledgedCover: boolean;
  release: (() => Promise<void>) | null;
  ready: boolean;
  open: boolean;
  epoch: number;
}

const overlays = new Set<Overlay>();
const listeners = new Set<() => void>();
const backingListeners = new Set<() => void>();
const pointers = new Set<number>();
const stagePointers = new Set<number>();
const pendingReleases = new Set<() => void>();
let observingPointers = false;
let consumeClick = false;
let acknowledgedCoverOverlays = 0;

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

let state = { live: false, raised: false, overlayOpen: false, placement: 0 };
let liveTarget: (DesktopBrowserPresentationTarget & { readonly surfaceId?: string }) | null = null;
let liveBounds: DesktopWindowRect | null = null;
let backing: NativeBrowserBacking | null = null;
let backingGeneration = 0;
let backingCaptureInFlight: Promise<void> | null = null;
let backingRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPresentations = 0;

function hasCoverOverlay(): boolean {
  for (const overlay of overlays) {
    if ((overlay.open && overlay.mode === "cover") || overlay.acquiredMode === "cover") return true;
  }
  return false;
}

function publish() {
  const raised = state.live && hasCoverOverlay();
  const overlayOpen = state.live && overlays.size > 0;
  state = { ...state, raised, overlayOpen };
  document.documentElement.classList.toggle("native-browser-live", state.live);
  for (const listener of listeners) listener();
}

function publishBacking() {
  for (const listener of backingListeners) listener();
}

function setBacking(next: NativeBrowserBacking | null) {
  if (backing && backing !== next) {
    try {
      backing.bitmap.close?.();
    } catch {
      /* Already closed. */
    }
  }
  backing = next;
  publishBacking();
}

function clearBacking() {
  backingGeneration += 1;
  if (backingRefreshTimer) {
    clearTimeout(backingRefreshTimer);
    backingRefreshTimer = null;
  }
  backingCaptureInFlight = null;
  if (backing !== null) setBacking(null);
}

function waitForPaintFrames(count = 2): Promise<void> {
  if (
    count <= 0 ||
    typeof requestAnimationFrame !== "function" ||
    document.visibilityState === "hidden"
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const step = (remaining: number) => {
      requestAnimationFrame(() => {
        if (remaining <= 1) resolve();
        else step(remaining - 1);
      });
    };
    step(count);
  });
}

function needsBackingCapture(): boolean {
  const bridge = desktopBridge()?.browserPresentation;
  if (!bridge?.captureOverlayBacking || !state.live || typeof createImageBitmap !== "function")
    return false;
  if (
    backing &&
    liveTarget &&
    backing.presentationId === liveTarget.presentationId &&
    (!liveTarget.surfaceId || backing.surfaceId === liveTarget.surfaceId)
  )
    return false;
  return true;
}

async function ensureBackingCaptured(forceRefresh = false): Promise<void> {
  if (!forceRefresh && !needsBackingCapture()) return;
  if (!forceRefresh && backingCaptureInFlight) return backingCaptureInFlight;
  const bridge = desktopBridge()?.browserPresentation;
  if (!bridge?.captureOverlayBacking || !state.live || typeof createImageBitmap !== "function")
    return;
  const generation = ++backingGeneration;
  const work = (async () => {
    const captured = await bridge.captureOverlayBacking?.().catch(() => null);
    if (!captured || generation !== backingGeneration || !state.live || !hasCoverOverlay()) return;
    const bytes = new Uint8Array(captured.bytes.byteLength);
    bytes.set(captured.bytes);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: captured.mimeType })).catch(
      () => null,
    );
    if (!bitmap) return;
    if (generation !== backingGeneration || !state.live || !hasCoverOverlay()) {
      try {
        bitmap.close?.();
      } catch {
        /* Already closed. */
      }
      return;
    }
    setBacking({
      bitmap,
      height: captured.height,
      presentationId: captured.presentationId,
      revision: captured.revision,
      surfaceId: captured.surfaceId,
      width: captured.width,
    });
    // Wait for React's canvas draw and compositor commit BEFORE telling main to conceal PageStage.
    await waitForPaintFrames(2);
  })().finally(() => {
    if (backingCaptureInFlight === work) backingCaptureInFlight = null;
  });
  backingCaptureInFlight = work;
  return work;
}

function scheduleBackingRefresh(delayMs: number) {
  if (backingRefreshTimer) clearTimeout(backingRefreshTimer);
  if (delayMs <= 0) {
    backingRefreshTimer = null;
    void ensureBackingCaptured(true);
    return;
  }
  backingRefreshTimer = setTimeout(() => {
    backingRefreshTimer = null;
    if (state.live && hasCoverOverlay()) void ensureBackingCaptured(true);
  }, delayMs);
}

function syncOverlay(overlay: Overlay) {
  const bridge = desktopBridge()?.browserPresentation;
  if (!bridge) {
    overlay.ready = true;
    overlay.notify(true);
    return;
  }
  const epoch = ++overlay.epoch;
  const targetMode = overlay.mode;
  // Ambient overlays never conceal PageStage; covering overlays can also mount
  // immediately when another covering overlay is already acknowledged by main
  // (e.g. a submenu inside an already-covering menu).
  const immediate =
    targetMode === "ambient" ||
    (!state.live && pendingPresentations === 0) ||
    (targetMode === "cover" && acknowledgedCoverOverlays > 0);
  overlay.release ??= async () => {
    overlay.epoch += 1;
    if (overlay.acknowledgedCover) {
      overlay.acknowledgedCover = false;
      acknowledgedCoverOverlays = Math.max(0, acknowledgedCoverOverlays - 1);
    }
    const shouldRelease = overlay.acquireSent;
    overlay.acquireSent = false;
    overlay.acquiredMode = null;
    if (shouldRelease) {
      await bridge.releaseOverlay({ overlayId: overlay.overlayId }).catch(() => undefined);
    }
    if (!hasCoverOverlay() && backing) {
      await waitForPaintFrames(1);
      if (!hasCoverOverlay()) clearBacking();
    }
  };
  if (immediate && !overlay.ready) {
    overlay.ready = true;
    overlay.notify(true);
  }
  const sendAcquire = () => {
    if (epoch !== overlay.epoch || !overlay.open) return;
    if (overlay.acquiredMode === targetMode) {
      if (!overlay.ready) {
        overlay.ready = true;
        overlay.notify(true);
      }
      return;
    }
    overlay.acquireSent = true;
    void bridge
      .acquireOverlay({ overlayId: overlay.overlayId, mode: targetMode })
      .then(async () => {
        if (epoch !== overlay.epoch || !overlay.open) return;
        overlay.acquiredMode = targetMode;
        if (targetMode === "cover" && !overlay.acknowledgedCover) {
          overlay.acknowledgedCover = true;
          acknowledgedCoverOverlays++;
        } else if (targetMode !== "cover" && overlay.acknowledgedCover) {
          overlay.acknowledgedCover = false;
          acknowledgedCoverOverlays = Math.max(0, acknowledgedCoverOverlays - 1);
        }
        publish();
        if (!hasCoverOverlay() && backing) {
          await waitForPaintFrames(1);
          if (!hasCoverOverlay()) clearBacking();
        }
        if (!overlay.ready) {
          overlay.ready = true;
          overlay.notify(true);
        }
      })
      .catch(() => {
        if (epoch === overlay.epoch && overlay.open) {
          overlay.ready = false;
          overlay.notify(false);
        }
      });
  };
  if (targetMode === "cover" && needsBackingCapture()) {
    void ensureBackingCaptured().then(sendAcquire, () => {
      if (epoch === overlay.epoch && overlay.open) {
        overlay.ready = false;
        overlay.notify(false);
      }
    });
  } else {
    sendAcquire();
  }
}

/** Register pending work before sending present/update, after existing overlay acquisitions. */
export function nativeBrowserPresentationPending(): () => void {
  pendingPresentations++;
  return () => {
    pendingPresentations--;
  };
}

/** Tokens belong to overlays and survive presentation switches and placement revisions. */
export function nativeBrowserPresented(
  target: DesktopBrowserPresentationTarget | null,
  info?: NativeBrowserPlacementInfo,
) {
  const live = target !== null;
  const previousTarget = liveTarget;
  const previousBounds = liveBounds;
  if (live) {
    observePointers();
    liveTarget = info?.surfaceId ? { ...target, surfaceId: info.surfaceId } : target;
    liveBounds = info?.bounds ? { ...info.bounds } : liveBounds;
  } else {
    liveTarget = null;
    liveBounds = null;
    pointers.clear();
    stagePointers.clear();
    consumeClick = false;
    for (const release of pendingReleases) release();
    pendingReleases.clear();
    clearBacking();
  }
  state = { ...state, live, placement: state.placement + (live ? 1 : 0) };
  publish();

  // If a covering overlay is open while the page switches tabs or resizes, keep the backing fresh.
  if (live && hasCoverOverlay()) {
    const surfaceChanged =
      previousTarget?.presentationId !== liveTarget?.presentationId ||
      previousTarget?.surfaceId !== liveTarget?.surfaceId;
    const sizeChanged =
      previousBounds !== null &&
      liveBounds !== null &&
      (previousBounds.width !== liveBounds.width || previousBounds.height !== liveBounds.height);
    if (surfaceChanged) scheduleBackingRefresh(0);
    else if (sizeChanged) scheduleBackingRefresh(80);
  }
}

/** Called by native presentation event listener when a pointer press hits the live page during an ambient overlay. */
export function notifyNativeBrowserOutsidePointer() {
  for (const overlay of Array.from(overlays)) {
    if (overlay.open && overlay.mode === "ambient") overlay.onOutsidePointer?.();
  }
}

/** Whether a CSS-pixel viewport rectangle intersects the active native browser pane (including optional shadow margin). */
export function intersectsNativeBrowser(
  rect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  },
  margin = 0,
): boolean {
  if (!state.live && pendingPresentations === 0) return false;
  const bounds = liveBounds;
  if (!bounds) return true;
  return !(
    rect.right + margin <= bounds.x ||
    rect.left - margin >= bounds.x + bounds.width ||
    rect.bottom + margin <= bounds.y ||
    rect.top - margin >= bounds.y + bounds.height
  );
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

export function useNativeBrowserBacking(): NativeBrowserBacking | null {
  return useSyncExternalStore(
    (listener) => {
      backingListeners.add(listener);
      return () => {
        backingListeners.delete(listener);
      };
    },
    () => backing,
  );
}

/** A closing drawer retains its token until its actual exit animations settle. */
export function useNativeBrowserOverlay(
  open = true,
  exitOrOptions?: (() => HTMLElement | null) | NativeBrowserOverlayOptions,
): boolean {
  const exitElement =
    typeof exitOrOptions === "function" ? exitOrOptions : exitOrOptions?.exitElement;
  const requestedMode: DesktopBrowserOverlayMode | null =
    typeof exitOrOptions === "function" || exitOrOptions?.mode === undefined
      ? "cover"
      : exitOrOptions.mode;
  const onOutsidePointer =
    typeof exitOrOptions === "function" ? undefined : exitOrOptions?.onOutsidePointer;
  const onOutsidePointerRef = useRef(onOutsidePointer);
  onOutsidePointerRef.current = onOutsidePointer;

  const [ready, setReady] = useState(
    () => !desktopBridge()?.browserPresentation || (open && requestedMode === "ambient"),
  );
  const held = useRef<Overlay | null>(null);
  const release = (overlay: Overlay, animations: readonly Animation[] = []) => {
    overlay.open = false;
    const finish = () => {
      overlays.delete(overlay);
      publish();
      void overlay.release?.();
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
    if (open && requestedMode !== null) {
      if (!held.current) {
        const overlay: Overlay = {
          overlayId: crypto.randomUUID(),
          notify: setReady,
          onOutsidePointer: () => onOutsidePointerRef.current?.(),
          mode: requestedMode,
          acquiredMode: null,
          acquireSent: false,
          acknowledgedCover: false,
          release: null,
          ready: false,
          open: true,
          epoch: 0,
        };
        held.current = overlay;
        overlays.add(overlay);
        publish();
        syncOverlay(overlay);
      } else if (held.current.mode !== requestedMode) {
        held.current.mode = requestedMode;
        publish();
        syncOverlay(held.current);
      }
    } else if ((!open || requestedMode === null) && held.current) {
      const overlay = held.current;
      held.current = null;
      release(overlay, exitElement?.()?.getAnimations() ?? []);
      setReady(false);
    }
  }, [exitElement, open, requestedMode]);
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
