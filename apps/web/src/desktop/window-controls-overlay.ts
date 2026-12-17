import type { OpensteerDesktopBridge } from "@opensteer/protocol/desktop";

const overlayClassName = "window-controls-overlay";
const fullScreenClassName = "electron-shell--fullscreen";

interface WindowControlsOverlay {
  readonly visible: boolean;
  addEventListener(type: "geometrychange", listener: EventListener): void;
  removeEventListener(type: "geometrychange", listener: EventListener): void;
}

interface NavigatorWithWindowControlsOverlay extends Navigator {
  readonly windowControlsOverlay?: WindowControlsOverlay;
}

/** What the window says of itself. An older desktop app says nothing of full screen. */
type WindowChromeBridge = Pick<
  OpensteerDesktopBridge,
  "isWindowFullScreen" | "onWindowFullScreenChanged"
>;

let stopObserving: (() => void) | null = null;

/**
 * Marks the document with the window it is drawn in, so the stylesheets can lay the titlebars out
 * around the window's own controls (desktop.css). Starting again replaces the last observation;
 * the returned cleanup ends this one.
 */
export function initializeDesktopWindowChrome(bridge?: WindowChromeBridge | null): () => void {
  stopObserving?.();

  const root = document.documentElement;
  root.classList.add("electron-shell");
  root.classList.toggle("electron-shell--macos", navigator.platform.startsWith("Mac"));

  const overlay = (navigator as NavigatorWithWindowControlsOverlay).windowControlsOverlay;
  const syncOverlay = () => {
    root.classList.toggle(overlayClassName, overlay?.visible === true);
  };
  syncOverlay();
  overlay?.addEventListener("geometrychange", syncOverlay);

  const stopFullScreen = observeFullScreen(bridge, (fullScreen) => {
    root.classList.toggle(fullScreenClassName, fullScreen);
  });

  const stop = () => {
    if (stopObserving !== stop) return;
    stopObserving = null;
    overlay?.removeEventListener("geometrychange", syncOverlay);
    stopFullScreen();
    root.classList.remove(overlayClassName, fullScreenClassName);
  };
  stopObserving = stop;
  return stop;
}

function observeFullScreen(
  bridge: WindowChromeBridge | null | undefined,
  update: (fullScreen: boolean) => void,
): () => void {
  // A change delivered after the read began wins over its older reply.
  let observed = false;
  const unsubscribe = bridge?.onWindowFullScreenChanged?.((fullScreen) => {
    observed = true;
    update(fullScreen);
  });
  void bridge
    ?.isWindowFullScreen?.()
    .then((fullScreen) => {
      if (!observed) update(fullScreen);
    })
    // Unanswered, the window keeps the room its controls take; the next change still counts.
    .catch(() => undefined);
  return () => {
    observed = true;
    unsubscribe?.();
  };
}
