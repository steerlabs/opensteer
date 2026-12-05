import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { BrowserTabPicture } from "../host/browser-tab-picture.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { useHostSelector } from "./use-host-snapshot.js";

interface Still {
  readonly tabId: string;
  picture: BrowserTabPicture | null;
  revision: string | null;
  /** What the tab looked like to its reader when this was last asked for. */
  stamp: string | null;
  /** A newer stamp arrived while a read was under way: ask once more when it lands. */
  stale: boolean;
  reading: boolean;
  queued: boolean;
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
      listeners: new Set(),
      picture: null,
      queued: false,
      reading: false,
      revision: null,
      stale: false,
      stamp: null,
      tabId,
    };
    cache.stills.set(tabId, still);
    if (cache.stills.size > kept)
      for (const [old, value] of cache.stills) {
        if (cache.stills.size <= kept) break;
        if (!value.listeners.size && !value.reading && !value.queued) cache.stills.delete(old);
      }
  }
  return still;
}

function drain(hostClient: HostClient, cache: ClientStillCache): void {
  while (cache.inFlight < maxConcurrentReads && cache.queue.length > 0) {
    const still = cache.queue.shift()!;
    still.queued = false;
    if (!still.listeners.size || still.reading) continue;
    if (hostClient.getSnapshot().connection !== "connected") continue;
    still.reading = true;
    still.stale = false;
    cache.inFlight += 1;
    void Promise.resolve()
      .then(() => hostClient.readBrowserTabStill(still.tabId, still.revision ?? undefined))
      .then(
        (result) => {
          if (result.unchanged === true) return;
          const next = result.still;
          still.revision = next?.revision ?? null;
          still.picture =
            next === null ? null : { height: next.height, uri: next.image, width: next.width };
          for (const listener of still.listeners) listener();
        },
        // A lost connection says nothing about the picture: what is held stays.
        () => undefined,
      )
      .then(() => {
        still.reading = false;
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
  if (still.queued || hostClient.getSnapshot().connection !== "connected") return;
  still.queued = true;
  cache.queue.push(still);
  drain(hostClient, cache);
}

/**
 * A small still of a page, window or phone tab, as the Home last carried it (a page's last
 * picture, a window's or phone's last poster): read when a card first shows it and
 * again whenever `stamp` changes (whatever the card knows that says the page may look different
 * now), and shared by every card of the tab. Null until one arrives, and for a tab the Home
 * holds no picture of. Asking never streams, wakes the tab or marks it used, and an answer that
 * the held picture is still the newest carries no image.
 */
export function useTabStill(
  hostClient: HostClient,
  tabId: string | null,
  stamp: string,
): BrowserTabPicture | null {
  const connection = useHostSelector(hostClient, selectConnection);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (tabId === null) return () => {};
      const cache = clientCache(hostClient);
      const still = entry(cache, tabId);
      still.listeners.add(listener);
      return () => {
        still.listeners.delete(listener);
        if (!still.listeners.size && still.queued) {
          still.queued = false;
          const index = cache.queue.indexOf(still);
          if (index !== -1) cache.queue.splice(index, 1);
        }
      };
    },
    [hostClient, tabId],
  );
  const get = useCallback(
    () => (tabId === null ? null : (caches.get(hostClient)?.stills.get(tabId)?.picture ?? null)),
    [hostClient, tabId],
  );
  const picture = useSyncExternalStore(subscribe, get, get);
  useEffect(() => {
    if (tabId === null || connection !== "connected") return;
    const cache = clientCache(hostClient);
    const still = entry(cache, tabId);
    if (still.stamp === stamp) return;
    still.stamp = stamp;
    enqueue(hostClient, cache, still);
  }, [connection, hostClient, stamp, tabId]);
  return picture;
}
