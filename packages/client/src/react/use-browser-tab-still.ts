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
  /** Moves when the held picture is forgotten, so a read begun before then lands nowhere. */
  generation: number;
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
      generation: 0,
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
    const generation = still.generation;
    void Promise.resolve()
      .then(() => hostClient.readBrowserTabStill(still.tabId, still.revision ?? undefined))
      .then(
        (result) => {
          if (result.unchanged === true || still.generation !== generation) return;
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
 * Drops the still held for `tabId` on this client: every card of the tab stops showing it at
 * once, a read already under way lands nowhere, and the next card to mount reads again. A view
 * calls it when the Home says the tab's picture is protected (a window minimized, the screen
 * locked, a permission missing): the Home drops that still, and a protected picture leaves every
 * screen, including a form mounted later from this cache.
 */
export function forgetTabStill(hostClient: HostClient, tabId: string): void {
  const still = caches.get(hostClient)?.stills.get(tabId);
  if (!still) return;
  still.generation += 1;
  still.stale = false;
  still.stamp = null;
  if (still.picture === null && still.revision === null) return;
  still.picture = null;
  still.revision = null;
  for (const listener of still.listeners) listener();
}

/**
 * A small still of a page or window tab, as the Home last carried it (a page's last picture, a
 * window's last poster): read when a card first shows it and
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
