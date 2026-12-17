import type { Tab } from "@opensteer/core";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { withholdTabPreview, type TabPreviewSource } from "../host/tab-preview.js";
import { useHostSelector } from "./use-host-snapshot.js";

interface Still {
  readonly tabId: string;
  picture: TabPreviewSource | null;
  /** Which document the picture and any reads belong to, independent of refresh stamps. */
  document: string | null;
  revision: string | null;
  /** What the tab looked like to its reader when this was last asked for. */
  stamp: string | null;
  /** A newer stamp arrived while a read was under way: ask once more when it lands. */
  stale: boolean;
  reading: "active" | "interrupted" | null;
  queued: boolean;
  /** Moves when the held picture is forgotten, so a read begun before then lands nowhere. */
  generation: number;
  /** Covered cards still observe invalidations but do not request pictures. */
  readers: number;
  readonly listeners: Set<() => void>;
}

interface ClientStillCache {
  readonly stills: Map<string, Still>;
  readonly queue: Still[];
  inFlight: number;
}

/** Stills kept beyond the cards on screen, so a grid scrolled back to shows them at once. */
const kept = 96;
/** Concurrent still reads per client, leaving the transport to the shell and to commands. */
const maxConcurrentReads = 4;
const caches = new WeakMap<HostClient, ClientStillCache>();
const selectConnection = (snapshot: HostSnapshot) => snapshot.connection;

function clientCache(hostClient: HostClient): ClientStillCache {
  let cache = caches.get(hostClient);
  if (!cache) {
    cache = { inFlight: 0, queue: [], stills: new Map() };
    caches.set(hostClient, cache);
  }
  return cache;
}

function entry(cache: ClientStillCache, tabId: string): Still {
  let still = cache.stills.get(tabId);
  if (!still) {
    still = {
      document: null,
      generation: 0,
      listeners: new Set(),
      picture: null,
      queued: false,
      readers: 0,
      reading: null,
      revision: null,
      stale: false,
      stamp: null,
      tabId,
    };
    cache.stills.set(tabId, still);
    if (cache.stills.size > kept)
      for (const [old, value] of cache.stills) {
        if (cache.stills.size <= kept) break;
        if (value !== still && !value.listeners.size && !value.reading && !value.queued)
          cache.stills.delete(old);
      }
  }
  return still;
}

function drain(hostClient: HostClient, cache: ClientStillCache): void {
  while (cache.inFlight < maxConcurrentReads && cache.queue.length > 0) {
    const still = cache.queue.shift()!;
    still.queued = false;
    const { connection, deploymentId } = hostClient.getSnapshot();
    if (!still.readers || connection !== "connected") {
      still.stamp = null;
      continue;
    }
    still.reading = "active";
    still.stale = false;
    cache.inFlight += 1;
    const generation = still.generation;
    void Promise.resolve()
      .then(() => hostClient.readBrowserTabStill(still.tabId, still.revision ?? undefined))
      .then(
        (result) => {
          if (result.unchanged === true || still.generation !== generation) return;
          const next = result.still;
          still.revision = next?.revision ?? null;
          still.picture =
            next === null
              ? null
              : {
                  cacheKey: `${deploymentId ?? "local"}:${still.tabId}:still:${next.revision}`,
                  height: next.height,
                  uri: next.image,
                  width: next.width,
                };
          for (const listener of still.listeners) listener();
        },
        // Keep the picture but allow this stamp to be tried again on reconnect or remount.
        () => {
          if (still.generation !== generation || still.stale) return;
          if (still.reading === "interrupted") still.stale = true;
          else still.stamp = null;
        },
      )
      .then(() => {
        still.reading = null;
        cache.inFlight -= 1;
        if (still.stale) enqueue(hostClient, cache, still);
        drain(hostClient, cache);
      });
  }
}

function enqueue(hostClient: HostClient, cache: ClientStillCache, still: Still): void {
  if (still.reading) {
    still.stale = true;
    return;
  }
  if (still.queued) return;
  still.queued = true;
  cache.queue.push(still);
  drain(hostClient, cache);
}

function cancelQueued(cache: ClientStillCache, still: Still): void {
  if (!still.queued && !still.stale) return;
  if (still.queued) {
    const index = cache.queue.indexOf(still);
    if (index !== -1) cache.queue.splice(index, 1);
    still.queued = false;
  }
  still.stale = false;
  still.stamp = null;
}

function reset(cache: ClientStillCache, still: Still): void {
  cancelQueued(cache, still);
  still.generation += 1;
  still.stamp = null;
  if (still.picture === null) return;
  still.picture = null;
  still.revision = null;
  for (const listener of still.listeners) listener();
}

/**
 * Drops the still held for `tabId` on this client: every card of the tab stops showing it at
 * once, a read already under way lands nowhere, and the next card to mount reads again. A view
 * calls it when the Home says the tab's picture is protected (a window minimized, the screen
 * locked, a permission missing): the Home drops that still, and a protected picture leaves every
 * screen, including a form mounted later from this cache.
 */
export function forgetTabStill(
  hostClient: HostClient,
  tabId: string,
  options?: { readonly untilCleanCapture?: boolean },
): void {
  const cache = caches.get(hostClient);
  const still = cache?.stills.get(tabId);
  if (cache && still) reset(cache, still);
  withholdTabPreview(hostClient, tabId, options);
}

/**
 * Cards share one still, read on first display and whenever `stamp` changes. The Home can
 * fill a missing picture from a loaded page without streaming, waking or marking the tab used.
 * An unchanged answer carries no image.
 */
export function useTabStill(
  hostClient: HostClient,
  tabId: string | null,
  stamp: string,
  options: { readonly enabled?: boolean; readonly tab?: Tab | null } = {},
): TabPreviewSource | null {
  const connection = useHostSelector(hostClient, selectConnection);
  const snapshot = hostClient.getSnapshot();
  const deploymentId = snapshot.deploymentId;
  const tab = options.tab ?? (tabId === null ? undefined : snapshot.tabs?.get(tabId));
  const available = tabId !== null && tab?.state !== "unavailable";
  const guest = tab?.kind === "page" && !tab.profile;
  const document = useMemo(
    () =>
      available
        ? JSON.stringify([
            deploymentId,
            tab?.kind,
            tab?.createdAt,
            tab?.profile?.profileId,
            tab?.url,
            tab?.preview?.ref,
          ])
        : null,
    [available, deploymentId, tab],
  );
  const navigating = tab?.kind === "page" && !!(tab.loading || tab.pendingUrl);
  const enabled = available && !navigating && options.enabled !== false;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (tabId === null) return () => {};
      const cache = clientCache(hostClient);
      const still = entry(cache, tabId);
      still.listeners.add(listener);
      if (enabled) still.readers += 1;
      return () => {
        still.listeners.delete(listener);
        if (enabled) still.readers -= 1;
        if (!still.readers) cancelQueued(cache, still);
        // A live Guest viewer may use a still while opening. Never keep it for the next mount.
        if (guest && !still.listeners.size) cache.stills.delete(tabId);
      };
    },
    [enabled, guest, hostClient, tabId],
  );
  const get = useCallback(() => {
    const still = tabId === null ? null : caches.get(hostClient)?.stills.get(tabId);
    return still?.document === document ? still.picture : null;
  }, [document, hostClient, tabId]);
  const picture = useSyncExternalStore(subscribe, get, get);
  useEffect(() => {
    if (tabId === null) return;
    const cache = clientCache(hostClient);
    const still = entry(cache, tabId);
    if (still.document !== document) {
      still.document = document;
      reset(cache, still);
    }
    // The load can settle without changing the stored tab's time, URL or title.
    if (navigating) still.stamp = null;
    if (!enabled) return;
    if (connection !== "connected") {
      // The old connection's read can reject after the new connection is already up.
      if (still.reading) still.reading = "interrupted";
      return;
    }
    if (still.stamp === stamp) return;
    still.stamp = stamp;
    enqueue(hostClient, cache, still);
  }, [connection, document, enabled, hostClient, navigating, stamp, tabId]);
  return picture;
}
