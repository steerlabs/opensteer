import { hostedIdentity } from "../host/hosted-browser-home.js";
import type { Tab } from "@opensteer/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import {
  canStoreTabPreview,
  getTabPreview,
  subscribeLocalTabPreview,
  withholdTabPreview,
  type TabPreviewSource,
} from "../host/tab-preview.js";
import { forgetTabStill, useTabStill } from "./use-browser-tab-still.js";
import { useHostSelector } from "./use-host-snapshot.js";

type PreviewOptions = { readonly enabled?: boolean; readonly stamp?: string };
const selectConnected = (snapshot: HostSnapshot) => snapshot.connection === "connected";
const selectDeploymentId = (snapshot: HostSnapshot) => snapshot.deploymentId;

/**
 * Resolved thumbnail source for a tab card across every tab kind (`page`, `window`, `phone`, `plugin`).
 *
 * Resolution order:
 * 1. Local-first write-through cache (0 ms for local phone tabs and freshly left tabs).
 * 2. Host persisted preview (`tab.preview` -> direct immutable authenticated HTTP + `expo-image`
 *    disk cache keyed by `deploymentId:tabId:ref`, zero extra RPC round-trips, offline-capable).
 * 3. Legacy `useTabStill` RPC when the preferred source is absent or failed to load.
 *
 * When `options.enabled` flips to `false` (for example, while a modal sheet is presented over the
 * tab grid), static local/persisted previews stay mounted (zero RPCs) and any already-loaded legacy
 * still is retained until the grid regains focus, so cards visible behind a modal never flash blank.
 */
export function useTabPreview(
  hostClient: HostClient,
  tab: Tab | null,
  options: PreviewOptions = {},
): TabPreviewSource | null {
  return useTabPreviewImage(hostClient, tab, options).picture;
}

/** For image views that can report a failed HTTP load and fall back to a still. */
export function useTabPreviewImage(
  hostClient: HostClient,
  tab: Tab | null,
  options: PreviewOptions = {},
) {
  const connected = useHostSelector(hostClient, selectConnected);
  const [authGeneration, setAuthGeneration] = useState(0);
  const [failed, setFailed] = useState<TabPreviewSource | null>(null);
  const authRetriedKeys = useRef(new Set<string>());
  const previousConnected = useRef(connected);
  useEffect(() => {
    if (!previousConnected.current && connected) {
      authRetriedKeys.current.clear();
    }
    previousConnected.current = connected;
  }, [connected]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const deploymentId = useHostSelector(hostClient, selectDeploymentId);
  const tabId = tab && canStoreTabPreview(tab) ? tab.tabId : null;
  // A live Guest page may have a still in Host memory. Never consult a saved
  // preview for it, and drop the subscription as soon as the card is hidden.
  const guestId =
    tab?.kind === "page" && !tab.profile && tab.state !== "unavailable" ? tab.tabId : null;
  const previewRef = tab?.preview?.ref ?? null;
  // An offline computer can return with the same valid preview. A protected one must replace it.
  const hiddenId =
    tab?.state === "unavailable" && tab.unavailableCode !== "computer-offline"
      ? tab.tabId
      : previewRef !== null
        ? guestId
        : null;
  useEffect(() => {
    if (hiddenId !== null) forgetTabStill(hostClient, hiddenId);
    else if (guestId !== null) withholdTabPreview(hostClient, guestId);
  }, [guestId, hiddenId, hostClient]);
  const previewWidth = tab?.preview?.width ?? null;
  const previewHeight = tab?.preview?.height ?? null;
  const currentOrigin = useMemo(() => {
    if (tab?.kind !== "page" || !tab.url) return null;
    try {
      return new URL(tab.url).origin;
    } catch {
      return null;
    }
  }, [tab?.kind, tab?.url]);

  const subscribeLocal = useCallback(
    (listener: () => void) =>
      tabId === null ? () => {} : subscribeLocalTabPreview(hostClient, tabId, listener),
    [hostClient, tabId],
  );
  // A reconnect or auth refresh renews the HTTP attempt (including its headers) without
  // changing the immutable disk key. A failed attempt cannot retry itself.
  const hostSource = useMemo<TabPreviewSource | null>(() => {
    if (tabId === null || previewRef === null || previewWidth === null || previewHeight === null)
      return null;
    return (
      hostClient.tabPreviewSource?.(tabId, {
        ref: previewRef,
        width: previewWidth,
        height: previewHeight,
      }) ?? null
    );
  }, [
    authGeneration,
    connected,
    deploymentId,
    hostClient,
    previewHeight,
    previewRef,
    previewWidth,
    tabId,
  ]);
  const latestHostSource = useRef(hostSource);
  latestHostSource.current = hostSource;

  const readPreview = useCallback(
    () =>
      tabId === null
        ? null
        : getTabPreview(hostClient, tabId, previewRef, currentOrigin, hostSource, tab?.url),
    [currentOrigin, deploymentId, hostClient, hostSource, previewRef, tabId, tab?.url],
  );
  const preferred = useSyncExternalStore(subscribeLocal, readPreview, readPreview);
  const onError = useCallback(
    (key: string) => {
      if (hostSource?.cacheKey !== key) return;
      const failedSource = hostSource;
      const previousAuth =
        failedSource.headers?.Authorization ?? failedSource.headers?.authorization ?? null;
      // Allow at most one credential refresh per (connection lifecycle, immutable image cacheKey),
      // regardless of credential rotation or A -> B -> A key switches during the same connection.
      if (
        connected &&
        typeof hostClient.refreshTabPreviewAuth === "function" &&
        !authRetriedKeys.current.has(key)
      ) {
        if (authRetriedKeys.current.size >= 64) {
          const oldest = authRetriedKeys.current.values().next().value;
          if (oldest !== undefined) authRetriedKeys.current.delete(oldest);
        }
        authRetriedKeys.current.add(key);
        void hostClient.refreshTabPreviewAuth().then((nextAuth) => {
          if (!mounted.current || latestHostSource.current !== failedSource) return;
          if (nextAuth && nextAuth !== previousAuth) {
            setAuthGeneration((value) => value + 1);
            return;
          }
          setFailed(failedSource);
        });
        return;
      }
      setFailed(failedSource);
    },
    [connected, hostClient, hostSource],
  );
  const withheld = preferred === "withheld";
  const resolvedPreferred = withheld ? null : preferred;
  const needsLegacy =
    !withheld &&
    (resolvedPreferred === "refresh" ||
      (resolvedPreferred === null
        ? hostSource === null
        : resolvedPreferred === failed ||
          (!connected && resolvedPreferred.cacheKey === failed?.cacheKey)));
  // Covered cards observe the same cache. Forgetting a sensitive picture clears them too.
  const legacy = useTabStill(
    hostClient,
    tab?.kind === "plugin"
      ? null
      : (tabId ?? (options.enabled !== false && hiddenId === null ? guestId : null)),
    options.stamp ?? "",
    {
      enabled: options.enabled !== false && needsLegacy && !hostedIdentity(tab?.tabId),
      tab,
    },
  );
  const picture: TabPreviewSource | null = withheld
    ? null
    : needsLegacy
      ? legacy
      : resolvedPreferred === "refresh"
        ? null
        : resolvedPreferred;
  return { picture, onError };
}
