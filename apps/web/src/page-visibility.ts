import { reportDisplayDiagnostic } from "./display-diagnostics.js";
import { desktopBridge } from "./desktop/desktop-bridge.js";

const listeners = new Set<() => void>();
let nativeVisible = false;
let stop: (() => void) | null = null;
let observedBridge: ReturnType<typeof desktopBridge> = null;
let unsubscribeBridge: (() => void) | undefined;
let bridgeGeneration = 0;
let notifyVisibilityChanged: (() => void) | null = null;

function visibilityBridge(): ReturnType<typeof desktopBridge> {
  const bridge = desktopBridge();
  return bridge !== null &&
    typeof bridge.onLocalVisibilityChanged === "function" &&
    typeof bridge.getLocalVisibility === "function"
    ? bridge
    : null;
}

/** The one local viewing decision, shared by transport and picture retainers. */
export function pageVisible(): boolean {
  return (
    (typeof document === "undefined" || document.visibilityState === "visible") &&
    (visibilityBridge() === null || nativeVisible)
  );
}

function syncPageHiddenAttribute(visible: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.pageHidden = visible ? "false" : "true";
}

function detachDesktopBridge(): void {
  bridgeGeneration += 1;
  unsubscribeBridge?.();
  unsubscribeBridge = undefined;
  observedBridge = null;
  nativeVisible = false;
}

/**
 * Reconciles the native visibility subscription with `desktopBridge()` so bridges
 * attached asynchronously after module startup (for example preview/mock desktop
 * bridges) are observed instead of leaving `nativeVisible` stuck at `false`.
 */
export function syncPageVisibilityBridge(): void {
  if (stop === null) {
    syncPageHiddenAttribute(pageVisible());
    return;
  }
  const current = visibilityBridge();
  if (current === observedBridge) return;
  detachDesktopBridge();
  observedBridge = current;
  if (current !== null) {
    const generation = bridgeGeneration;
    let receivedChange = false;
    unsubscribeBridge = current.onLocalVisibilityChanged((visible) => {
      if (bridgeGeneration !== generation) return;
      receivedChange = true;
      nativeVisible = visible;
      notifyVisibilityChanged?.();
    });
    void current
      .getLocalVisibility()
      .then((visible) => {
        // A lock delivered after the read began wins over its older reply.
        if (bridgeGeneration !== generation || receivedChange) return;
        nativeVisible = visible;
        notifyVisibilityChanged?.();
      })
      .catch(() => undefined);
  }
  notifyVisibilityChanged?.();
}

/** Keeps `html[data-page-hidden]` in sync so hidden windows pause CSS animations and blur. */
export function installPageVisibilityAttribute(): () => void {
  syncPageHiddenAttribute(pageVisible());
  return observePageVisibility(() => syncPageHiddenAttribute(pageVisible()));
}

export function observePageVisibility(listener: () => void): () => void {
  listeners.add(listener);
  if (stop === null) {
    let previous = pageVisible();
    let previousInputs = "";
    syncPageHiddenAttribute(previous);
    const changed = () => {
      const visible = pageVisible();
      syncPageHiddenAttribute(visible);
      const documentVisibility = document.visibilityState;
      const inputs = `${documentVisibility}:${nativeVisible}:${visible}`;
      if (inputs !== previousInputs) {
        previousInputs = inputs;
        reportDisplayDiagnostic({
          transition: "visibility",
          documentVisibility,
          nativeVisible,
          visible,
        });
      }
      if (visible === previous) return;
      previous = visible;
      for (const notify of listeners) notify();
    };
    notifyVisibilityChanged = changed;
    changed();
    document.addEventListener("visibilitychange", changed);
    stop = () => {
      document.removeEventListener("visibilitychange", changed);
      detachDesktopBridge();
      notifyVisibilityChanged = null;
    };
  }
  syncPageVisibilityBridge();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stop?.();
      stop = null;
    }
  };
}
