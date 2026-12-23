import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { browserPageSite, lastTabIcon } from "@opensteer/protocol";
import { useHostSelector } from "./use-host-snapshot.js";

interface Icon {
  readonly tabId: string;
  readonly iconRef: string;
  /** The site a closed tab's icon is wanted for; null for an open tab, whose ref names its icon. */
  readonly site: string | null;
  src: string | null;
  /** The Home answered that a closed tab has none of this site. */
  none: boolean;
  reading: boolean;
  queued: boolean;
  tries: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly listeners: Set<() => void>;
}

interface ClientIconCache {
  readonly icons: Map<string, Icon>;
  readonly queue: Icon[];
  inFlight: number;
}

/** A miss waits this long before each retry, then waits for a reconnect or a new reader. */
const retries = [250, 1_000];
/** Icons kept beyond the ones a row shows now; a long list scrolls back to them at once. */
const kept = 2_048;
/** Concurrent icon reads per client, keeping transport capacity free for shell and command RPCs. */
const maxConcurrentReads = 6;
const caches = new WeakMap<HostClient, ClientIconCache>();
const selectConnection = (snapshot: HostSnapshot) => snapshot.connection;

function clientCache(hostClient: HostClient): ClientIconCache {
  let cache = caches.get(hostClient);
  if (!cache) {
    cache = { icons: new Map(), queue: [], inFlight: 0 };
    caches.set(hostClient, cache);
  }
  return cache;
}

function entry(
  hostClient: HostClient,
  key: string,
  { iconRef, site, tabId }: Pick<Icon, "iconRef" | "site" | "tabId">,
): Icon {
  const cache = clientCache(hostClient);
  let icon = cache.icons.get(key);
  if (!icon) {
    icon = {
      tabId,
      iconRef,
      site,
      src: null,
      none: false,
      reading: false,
      queued: false,
      tries: 0,
      timer: undefined,
      listeners: new Set(),
    };
    cache.icons.set(key, icon);
    if (cache.icons.size > kept)
      for (const [old, value] of cache.icons) {
        if (cache.icons.size <= kept) break;
        if (!value.listeners.size && !value.reading && !value.queued) cache.icons.delete(old);
      }
  }
  return icon;
}

function dequeue(cache: ClientIconCache, icon: Icon) {
  if (!icon.queued) return;
  icon.queued = false;
  const index = cache.queue.indexOf(icon);
  if (index !== -1) cache.queue.splice(index, 1);
}

function drain(hostClient: HostClient, cache: ClientIconCache) {
  while (cache.inFlight < maxConcurrentReads && cache.queue.length > 0) {
    const icon = cache.queue.shift()!;
    icon.queued = false;
    if (!icon.listeners.size || icon.src !== null || icon.reading) continue;
    if (hostClient.getSnapshot().connection !== "connected") continue;
    icon.reading = true;
    cache.inFlight += 1;
    let request: Promise<string | null | undefined>;
    try {
      request =
        icon.site === null
          ? hostClient.readBrowserTabIcon(icon.tabId, icon.iconRef)
          : hostClient.readClosedTabIcon(icon.tabId, icon.site);
    } catch {
      request = Promise.resolve(undefined);
    }
    void request
      .catch(() => undefined)
      .then((src) => {
        icon.reading = false;
        cache.inFlight -= 1;
        if (src) {
          icon.src = src;
          for (const listener of icon.listeners) listener();
        } else if (src === null && icon.site !== null) {
          icon.none = true;
        } else {
          // A lost connection or a catalog race says nothing about immutable icon content.
          const delay = retries[icon.tries++];
          if (delay === undefined || !icon.listeners.size) icon.tries = 0;
          else
            icon.timer = setTimeout(() => {
              icon.timer = undefined;
              enqueue(hostClient, cache, icon);
            }, delay);
        }
        drain(hostClient, cache);
      });
  }
}

function enqueue(hostClient: HostClient, cache: ClientIconCache, icon: Icon) {
  if (icon.src !== null || icon.none || icon.reading || icon.queued || icon.timer !== undefined)
    return;
  if (hostClient.getSnapshot().connection !== "connected") return;
  icon.queued = true;
  cache.queue.push(icon);
  drain(hostClient, cache);
}

/**
 * A page tab's stored site icon, read once per client, tab and reference and
 * shared by every row that shows it; null until it arrives, when a row shows
 * its glyph. A tab asleep or never shown here is read the same: reading an
 * icon never wakes or binds the page. A tab that has closed (`lastTabIcon`) has
 * the icon of the last site it was on, which is drawn only for a page `url` of
 * that site: agents take one tab through many.
 */
export function useTabIcon(
  hostClient: HostClient,
  tabId: string | null,
  iconRef: string | null,
  url: string | null = null,
): string | null {
  const connection = useHostSelector(hostClient, selectConnection);
  const site = iconRef === lastTabIcon ? browserPageSite(url ?? "") : null;
  const key =
    tabId === null || iconRef === null || site === ""
      ? null
      : `${tabId}\u0000${iconRef}\u0000${site ?? ""}`;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (key === null || tabId === null || iconRef === null) return () => {};
      const cache = clientCache(hostClient);
      const icon = entry(hostClient, key, { iconRef, site, tabId });
      icon.listeners.add(listener);
      return () => {
        icon.listeners.delete(listener);
        if (!icon.listeners.size) {
          dequeue(cache, icon);
          if (icon.timer !== undefined) {
            clearTimeout(icon.timer);
            icon.timer = undefined;
            icon.tries = 0;
          }
        }
      };
    },
    [hostClient, iconRef, key, site, tabId],
  );
  const get = useCallback(
    () => (key === null ? null : (caches.get(hostClient)?.icons.get(key)?.src ?? null)),
    [hostClient, key],
  );
  const src = useSyncExternalStore(subscribe, get, get);
  useEffect(() => {
    if (key !== null && tabId !== null && iconRef !== null && connection === "connected")
      enqueue(
        hostClient,
        clientCache(hostClient),
        entry(hostClient, key, { iconRef, site, tabId }),
      );
  }, [connection, hostClient, iconRef, key, site, tabId]);
  return src;
}
