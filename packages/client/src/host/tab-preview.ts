import type { Tab, TabPreview } from "@opensteer/core";
import type { HostClient } from "./client.js";

/**
 * A resolved image source for a tab preview card:
 * - On mobile, persisted previews are disk-cached by `cacheKey` so they work offline.
 * - On web/Electron, rendered via `<img src={uri}>` using native browser HTTP caching.
 */
export interface TabPreviewSource {
  readonly uri: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cacheKey: string;
  readonly width: number;
  readonly height: number;
}

interface LocalPreviewEntry {
  readonly source: TabPreviewSource;
  readonly deploymentId: string | null;
  readonly url: string | undefined;
  readonly profileId: string | undefined;
  /** The Host ref this local capture was uploaded as, once known. */
  ref: string | null;
  /** The previous Host ref may remain visible until the upload reaches the catalog. */
  hostRef: string | null;
  /** The page origin this snapshot was captured on, if applicable. */
  readonly origin: string | null;
}

interface LocalPreviewStore {
  readonly entries: Map<string, LocalPreviewEntry>;
  /** Never reopen a disk-cached preview after navigation or protection, even if the row lags. */
  readonly refs: Map<
    string,
    { ref: string; origin: string | null; url: string | undefined; blocked: boolean }
  >;
  readonly listeners: Map<string, Set<() => void>>;
}

const maxLocalEntries = 32;
const maxRecentRefs = 96;
const localStores = new WeakMap<HostClient, LocalPreviewStore>();
let localRevision = 0;

export function canStoreTabPreview(tab: Tab): boolean {
  return tab.state !== "unavailable" && (tab.kind !== "page" || tab.profile != null);
}

function storeOf(client: HostClient): LocalPreviewStore {
  let store = localStores.get(client);
  if (!store) {
    store = { entries: new Map(), refs: new Map(), listeners: new Map() };
    localStores.set(client, store);
  }
  return store;
}

function notify(store: LocalPreviewStore, tabId: string): void {
  const listeners = store.listeners.get(tabId);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function rememberRef(
  client: HostClient,
  tabId: string,
  ref: string,
  origin: string | null,
  blocked: boolean,
  url?: string,
): void {
  const { refs, listeners } = storeOf(client);
  refs.delete(tabId);
  refs.set(tabId, { ref, origin, url, blocked });
  // Discard inactive history first. A protected ref still present in the catalog stays withheld.
  if (refs.size <= maxRecentRefs) return;
  const tabs = client.getSnapshot().tabs;
  for (const [id, previous] of refs) {
    if (id === tabId || listeners.has(id)) continue;
    if (previous.blocked && tabs?.get(id)?.preview?.ref === previous.ref) continue;
    refs.delete(id);
    if (refs.size <= maxRecentRefs) break;
  }
}

/**
 * Local-first write-through: immediately caches a snapshot captured on this device (e.g. a local
 * phone WebView tab parking, or a remote stream leaving) so the Tabs grid renders the fresh frame
 * at 0 ms without waiting for Host upload/re-download.
 */
export function rememberLocalTabPreview(
  client: HostClient,
  tabId: string,
  input: {
    readonly uri: string;
    readonly width: number;
    readonly height: number;
    readonly ref?: string | null;
    readonly origin?: string | null;
  },
): void {
  const { deploymentId, tabs } = client.getSnapshot();
  const tab = tabs?.get(tabId);
  if (tabs && (!tab || !canStoreTabPreview(tab))) {
    forgetLocalTabPreview(client, tabId);
    return;
  }
  const store = storeOf(client);
  const cacheKey = `${deploymentId ?? "local"}:${tabId}:local:${input.ref ?? ++localRevision}`;
  store.entries.delete(tabId);
  store.entries.set(tabId, {
    source: {
      uri: input.uri,
      cacheKey,
      width: input.width,
      height: input.height,
    },
    deploymentId,
    url: tab?.url,
    profileId: tab?.profile?.profileId,
    ref: input.ref ?? null,
    hostRef: tab?.preview?.ref ?? null,
    origin: input.origin ?? null,
  });
  while (store.entries.size > maxLocalEntries) {
    const oldest = store.entries.keys().next().value;
    if (oldest === undefined) break;
    store.entries.delete(oldest);
  }
  notify(store, tabId);
}

/** Records the canonical Host `ref` returned after uploading a local snapshot so we keep serving it without re-downloading. */
export function bindLocalTabPreviewRef(
  client: HostClient,
  tabId: string,
  preview: TabPreview,
): void {
  const store = localStores.get(client);
  const entry = store?.entries.get(tabId);
  if (!entry) return;
  entry.ref = preview.ref;
}

export function getLocalTabPreview(
  client: HostClient,
  tabId: string,
  hostPreviewRef: string | null | undefined,
  currentOrigin?: string | null,
): TabPreviewSource | null {
  const store = localStores.get(client);
  const entry = store?.entries.get(tabId);
  if (!entry) return null;
  const { deploymentId, tabs } = client.getSnapshot();
  const tab = tabs?.get(tabId);
  if (
    deploymentId !== entry.deploymentId ||
    (tabs && (!tab || !canStoreTabPreview(tab))) ||
    tab?.url !== entry.url ||
    tab?.profile?.profileId !== entry.profileId ||
    (entry.origin !== null && currentOrigin !== undefined && currentOrigin !== entry.origin)
  ) {
    store?.entries.delete(tabId);
    return null;
  }
  if ((hostPreviewRef ?? null) !== entry.hostRef) {
    // Our own upload keeps the local frame. A clear or somebody else's replacement wins.
    if (!hostPreviewRef || hostPreviewRef !== entry.ref) {
      store?.entries.delete(tabId);
      return null;
    }
    entry.hostRef = hostPreviewRef;
  }
  return entry.source;
}

/** Resolve the two sources that do not require a still read. */
export function getTabPreview(
  client: HostClient,
  tabId: string,
  ref: string | null,
  origin: string | null,
  persisted: TabPreviewSource | null,
  url?: string,
): TabPreviewSource | "refresh" | null {
  const local = getLocalTabPreview(client, tabId, ref, origin);
  if (ref === null) return local;
  const previous = localStores.get(client)?.refs.get(tabId);
  if (previous?.ref !== ref) {
    rememberRef(client, tabId, ref, origin, false, url);
  } else if (previous.blocked || previous.origin !== origin) {
    previous.blocked = true;
    // Only the old Host ref is stale. A new local capture has already been
    // checked against the current address, profile and deployment above.
    return local;
  } else if (previous.url !== url) {
    // A catalog update can race the preview clear. Never pair the previous
    // page with a new title. Unlike protected refs, this can request a still.
    return local ?? "refresh";
  }
  return local ?? persisted;
}

/** A protected media event can arrive before the Host clears its catalog row. */
export function withholdTabPreview(client: HostClient, tabId: string): void {
  const store = storeOf(client);
  const ref = client.getSnapshot().tabs?.get(tabId)?.preview?.ref ?? store.refs.get(tabId)?.ref;
  if (ref) rememberRef(client, tabId, ref, null, true);
  store.entries.delete(tabId);
  notify(store, tabId);
}

export function forgetLocalTabPreview(client: HostClient, tabId: string): void {
  const store = localStores.get(client);
  if (!store?.entries.delete(tabId)) return;
  notify(store, tabId);
}

export function subscribeLocalTabPreview(
  client: HostClient,
  tabId: string,
  listener: () => void,
): () => void {
  const store = storeOf(client);
  let listeners = store.listeners.get(tabId);
  if (!listeners) {
    listeners = new Set();
    store.listeners.set(tabId, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) store.listeners.delete(tabId);
  };
}
