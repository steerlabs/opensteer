import { clientScopeKey } from "@opensteer/client/connections";
import type { TabTarget } from "@opensteer/core";
import { workspaceBrowsers } from "@opensteer/client/host";
import { browserViewerGraceMs, machineSelfRunnerId, type HostClient } from "@opensteer/client/host";
import { WebMediaViewerClient, type DesktopMediaPortOpener } from "./media-viewer-client.js";

interface MediaViewerEntry {
  viewer: WebMediaViewerClient | null;
  openDesktopPort?: DesktopMediaPortOpener | undefined;
  stopAuthority?: (() => void) | undefined;
  stopLifecycle?: (() => void) | undefined;
  stopHostWatch?: (() => void) | undefined;
  readonly listeners: Set<() => void>;
  pauseTimer: ReturnType<typeof setTimeout> | null;
  unavailable: boolean;
  disposed: boolean;
}

const entries = new WeakMap<HostClient, MediaViewerEntry>();

function entryFor(hostClient: HostClient): MediaViewerEntry {
  let entry = entries.get(hostClient);
  if (!entry) {
    entry = {
      viewer: null,
      listeners: new Set(),
      pauseTimer: null,
      unavailable: false,
      disposed: false,
    };
    entries.set(hostClient, entry);
  }
  return entry;
}

function notifyEntryListeners(entry: MediaViewerEntry): void {
  for (const listener of Array.from(entry.listeners)) {
    listener();
  }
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
  entry.stopHostWatch?.();
  entry.stopHostWatch = undefined;
  closeViewer(entry);
  entry.listeners.clear();
}

function closeViewer(entry: MediaViewerEntry): void {
  const hadViewer = entry.viewer !== null;
  entry.stopAuthority?.();
  entry.stopAuthority = undefined;
  if (entry.pauseTimer !== null) {
    clearTimeout(entry.pauseTimer);
    entry.pauseTimer = null;
  }
  entry.stopLifecycle?.();
  entry.stopLifecycle = undefined;
  entry.viewer?.dispose();
  entry.viewer = null;
  if (hadViewer) notifyEntryListeners(entry);
}

/**
 * Subscribes to shared viewer replacement/availability changes for `hostClient`
 * (e.g. when authority changes dispose the old viewer and a later re-login allows
 * acquiring a fresh one).
 */
export function subscribeWebMediaViewer(hostClient: HostClient, listener: () => void): () => void {
  const entry = entryFor(hostClient);
  entry.listeners.add(listener);
  if (!entry.stopHostWatch && typeof hostClient.subscribe === "function") {
    entry.stopHostWatch = hostClient.subscribe(() => {
      if (entry.disposed || entry.unavailable || entry.viewer !== null) return;
      if (hostClient.getSnapshot?.().session === "authenticated") {
        notifyEntryListeners(entry);
      }
    });
  }
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      entry.stopHostWatch?.();
      entry.stopHostWatch = undefined;
    }
  };
}

/** A committed foreground open can overlap the authenticated handshake with tab.open. */
export function preconnectWebMediaViewer(hostClient: HostClient): (() => void) | undefined {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const snapshot = hostClient.getSnapshot();
  if (snapshot.session !== "authenticated" || !snapshot.user || !snapshot.deploymentId) return;
  return acquireWebMediaViewer(hostClient)?.preconnect();
}

export function preconnectPage(
  hostClient: HostClient,
  target: TabTarget,
  hereId: string | null,
): (() => void) | undefined {
  if (target.kind !== "page" || workspaceBrowsers(hostClient).forTarget(target).hosted) return;
  if (hereId !== null) {
    const { machines, browserProfiles } = hostClient.getSnapshot();
    const here = machines.find(
      (machine) => machine.id === hereId || machineSelfRunnerId(machine) === hereId,
    );
    if ("computerId" in target && target.computerId === (here?.id ?? hereId)) return;
    if ("profileId" in target) {
      const home = browserProfiles.find((profile) => profile.id === target.profileId)?.homeRunnerId;
      if (here && home && machineSelfRunnerId(here) === home) return;
    }
  }
  return preconnectWebMediaViewer(hostClient);
}

/**
 * Returns the shared off-main-thread `WebMediaViewerClient` for `hostClient`,
 * or `null` when running in a mock/test environment without Worker +
 * `OffscreenCanvas` + image or video decoding or without a real `/v1/media` endpoint.
 */
export function acquireWebMediaViewer(hostClient: HostClient): WebMediaViewerClient | null {
  if (!WebMediaViewerClient.isSupported()) return null;
  const entry = entryFor(hostClient);
  if (entry.disposed || entry.unavailable) return null;
  if (entry.viewer) {
    if (entry.viewer.workerFailed) {
      entry.unavailable = true;
      closeViewer(entry);
      return null;
    }
    return entry.viewer;
  }
  const currentSnapshot = hostClient.getSnapshot?.();
  if (
    currentSnapshot &&
    (currentSnapshot.session === "authentication-required" ||
      (currentSnapshot.session === "checking" && !currentSnapshot.user))
  ) {
    return null;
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
  // One HostClient can outlive a login. Never lend its previous authenticated socket
  // to the next login, even when the same person signs in again.
  const { deploymentId, user, sessionId } = hostClient.getSnapshot();
  const login = clientScopeKey(hostClient.connection.getSnapshot().scope);
  const stopLogin = hostClient.connection.subscribe(() => {
    if (
      entry.viewer === viewer &&
      clientScopeKey(hostClient.connection.getSnapshot().scope) !== login
    )
      closeViewer(entry);
  });
  const stopSession = hostClient.subscribe(() => {
    if (entry.viewer !== viewer) return;
    const next = hostClient.getSnapshot();
    // Preserve the live viewer across transient same-login `"checking"` states
    // (e.g. `HostClient.reauthenticate()`), while immediately tearing down on
    // `"authentication-required"` or any deployment/user/session identity change.
    if (
      next.session === "authentication-required" ||
      next.deploymentId !== deploymentId ||
      next.user?.id !== user?.id ||
      next.sessionId !== sessionId
    )
      closeViewer(entry);
  });
  entry.stopAuthority = () => {
    stopLogin();
    stopSession();
  };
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
