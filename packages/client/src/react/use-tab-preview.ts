import type { Tab } from "@opensteer/core";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { HostClient } from "../host/client.js";
import {
  getLocalTabPreview,
  subscribeLocalTabPreview,
  type TabPreviewSource,
} from "../host/tab-preview.js";
import { useTabStill } from "./use-browser-tab-still.js";

/**
 * Resolved thumbnail source for a tab card across every tab kind (`page`, `window`, `phone`, `plugin`).
 *
 * Resolution order:
 * 1. Local-first write-through cache (0 ms for local phone tabs and freshly left tabs).
 * 2. Host persisted preview (`tab.preview` -> direct immutable authenticated HTTP + `expo-image`
 *    disk cache keyed by `deploymentId:tabId:ref`, zero extra RPC round-trips, offline-capable).
 * 3. Legacy `useTabStill` RPC fallback only when the tab has no persisted `tab.preview` yet.
 *
 * When `options.enabled` flips to `false` (for example, while a modal sheet is presented over the
 * tab grid), static local/persisted previews stay mounted (zero RPCs) and any already-loaded legacy
 * still is retained until the grid regains focus, so cards visible behind a modal never flash blank.
 */
export function useTabPreview(
  hostClient: HostClient,
  tab: Tab | null,
  options: { readonly enabled?: boolean; readonly stamp?: string } = {},
): TabPreviewSource | null {
  const available = tab !== null && tab.state !== "unavailable";
  const fetchEnabled = options.enabled !== false && available;
  const tabId = available ? tab.tabId : null;
  const previewRef = tab?.preview?.ref ?? null;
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
  const readLocal = useCallback(
    () =>
      tabId === null ? null : getLocalTabPreview(hostClient, tabId, previewRef, currentOrigin),
    [currentOrigin, hostClient, previewRef, tabId],
  );
  const local = useSyncExternalStore(subscribeLocal, readLocal, readLocal);

  const hostSource = useMemo<TabPreviewSource | null>(() => {
    if (
      !available ||
      tabId === null ||
      previewRef === null ||
      previewWidth === null ||
      previewHeight === null
    )
      return null;
    return (
      hostClient.tabPreviewSource?.(tabId, {
        ref: previewRef,
        width: previewWidth,
        height: previewHeight,
      }) ?? null
    );
  }, [available, hostClient, previewHeight, previewRef, previewWidth, tabId]);

  // Only consult the legacy RPC still path when focused and no local or persisted Host preview exists.
  const needsLegacy =
    fetchEnabled && local === null && hostSource === null && tab?.kind !== "plugin";
  const legacy = useTabStill(hostClient, needsLegacy ? tabId : null, options.stamp ?? "");

  // Keep the last legacy still for this tabId while a modal temporarily covers the grid.
  const heldLegacy = useRef<{ readonly tabId: string; readonly source: TabPreviewSource } | null>(
    null,
  );
  const legacySource = useMemo<TabPreviewSource | null>(() => {
    if (legacy === null || tabId === null) return null;
    const deploymentId = hostClient.getSnapshot().deploymentId ?? "local";
    return {
      uri: legacy.uri,
      cacheKey: `${deploymentId}:${tabId}:still`,
      width: legacy.width,
      height: legacy.height,
    };
  }, [hostClient, legacy, tabId]);
  useEffect(() => {
    if (!available || tabId === null) {
      heldLegacy.current = null;
      return;
    }
    if (legacySource !== null) {
      heldLegacy.current = { tabId, source: legacySource };
    } else if (fetchEnabled) {
      heldLegacy.current = null;
    }
  }, [available, fetchEnabled, legacySource, tabId]);

  return useMemo<TabPreviewSource | null>(() => {
    if (!available || tabId === null) return null;
    if (local !== null) return local;
    if (hostSource !== null) return hostSource;
    if (legacySource !== null) return legacySource;
    if (!fetchEnabled && heldLegacy.current?.tabId === tabId) return heldLegacy.current.source;
    return null;
  }, [available, fetchEnabled, hostSource, legacySource, local, tabId]);
}
