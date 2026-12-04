import { browserViewerGraceMs, type HostClient } from "@opensteer/client/host";
import { WebMediaViewerClient, type DesktopMediaPortOpener } from "./media-viewer-client.js";

interface MediaViewerEntry {
  viewer: WebMediaViewerClient | null;
  openDesktopPort?: DesktopMediaPortOpener | undefined;
  stopLifecycle?: (() => void) | undefined;
  pauseTimer: ReturnType<typeof setTimeout> | null;
  unavailable: boolean;
  disposed: boolean;
}

const entries = new WeakMap<HostClient, MediaViewerEntry>();

function entryFor(hostClient: HostClient): MediaViewerEntry {
  let entry = entries.get(hostClient);
  if (!entry) {
    entry = { viewer: null, pauseTimer: null, unavailable: false, disposed: false };
    entries.set(hostClient, entry);
  }
  return entry;
}

/**
 * Registers Desktop Main's direct binary `/v1/media` `MessagePort` opener for a
 * `HostClient` before any browser viewport renders.
 */
export function registerDesktopMediaPortOpener(
  hostClient: HostClient,
  openDesktopPort: DesktopMediaPortOpener,
): void {
  const entry = entryFor(hostClient);
  entry.openDesktopPort = openDesktopPort;
}

/**
 * Disposes any Worker/media link associated with `hostClient`. Safe to call
 * unconditionally alongside `hostClient.dispose()`.
 */
export function disposeWebMediaViewer(hostClient: HostClient): void {
  const entry = entries.get(hostClient);
  if (!entry || entry.disposed) return;
  entry.disposed = true;
  if (entry.pauseTimer !== null) {
    clearTimeout(entry.pauseTimer);
    entry.pauseTimer = null;
  }
  entry.stopLifecycle?.();
  entry.stopLifecycle = undefined;
  entry.viewer?.dispose();
  entry.viewer = null;
}

/**
 * Returns the shared off-main-thread `WebMediaViewerClient` for `hostClient`,
 * or `null` when running in a mock/test environment without Worker +
 * `OffscreenCanvas` + `VideoDecoder` or without a real `/v1/media` endpoint.
 */
export function acquireWebMediaViewer(hostClient: HostClient): WebMediaViewerClient | null {
  if (!WebMediaViewerClient.isSupported()) return null;
  const entry = entryFor(hostClient);
  if (entry.disposed || entry.unavailable) return null;
  if (entry.viewer) {
    if (entry.viewer.workerFailed) {
      entry.unavailable = true;
      entry.viewer.dispose();
      entry.viewer = null;
      return null;
    }
    return entry.viewer;
  }

  const openDesktopPort = entry.openDesktopPort;
  const mediaWsUrl = openDesktopPort ? undefined : hostClient.mediaWebSocketUrl?.();
  if (!openDesktopPort && !mediaWsUrl) return null;

  let viewer: WebMediaViewerClient;
  try {
    viewer = openDesktopPort
      ? new WebMediaViewerClient({ openDesktopPort })
      : new WebMediaViewerClient({ wsUrl: mediaWsUrl! });
  } catch {
    entry.unavailable = true;
    return null;
  }

  entry.viewer = viewer;
  const stopLifecycle = hostClient.subscribeLifecycle?.((event) => {
    if (entry.disposed) return;
    if (event === "background") {
      if (entry.pauseTimer !== null) return;
      entry.pauseTimer = setTimeout(() => {
        entry.pauseTimer = null;
        if (!entry.disposed) viewer.pause();
      }, browserViewerGraceMs);
    } else if (event === "foreground") {
      if (entry.pauseTimer !== null) {
        clearTimeout(entry.pauseTimer);
        entry.pauseTimer = null;
      }
      viewer.resume();
      viewer.nudgeReconnect();
    } else if (event === "network") {
      if (entry.pauseTimer === null) {
        viewer.reconnect();
      }
    }
  });
  if (stopLifecycle) entry.stopLifecycle = stopLifecycle;

  return viewer;
}
