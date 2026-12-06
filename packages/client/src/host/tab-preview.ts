import type { TabPreview } from "@opensteer/core";
import type { HostClient } from "./client.js";

/**
 * A resolved image source for a tab preview card:
 * - On mobile, passed straight to `expo-image` with `cachePolicy="memory-disk"` and `cacheKey` so
 *   repeat opens render synchronously from disk even offline or while reconnecting.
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
  /** The Host ref this local capture was uploaded as, once known. */
  ref: string | null;
}

interface LocalPreviewStore {
  readonly entries: Map<string, LocalPreviewEntry>;
  readonly listeners: Map<string, Set<() => void>>;
}

const maxLocalEntries = 32;
const localStores = new WeakMap<HostClient, LocalPreviewStore>();

function storeOf(client: HostClient): LocalPreviewStore {
  let store = localStores.get(client);
  if (!store) {
    store = { entries: new Map(), listeners: new Map() };
    localStores.set(client, store);
  }
  return store;
}

function notify(store: LocalPreviewStore, tabId: string): void {
  const listeners = store.listeners.get(tabId);
  if (!listeners) return;
  for (const listener of listeners) listener();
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
  },
): void {
  const store = storeOf(client);
  const deploymentId = client.getSnapshot().deploymentId ?? "local";
  const cacheKey = `${deploymentId}:${tabId}:local:${input.ref ?? Date.now()}`;
  store.entries.delete(tabId);
  store.entries.set(tabId, {
    source: {
      uri: input.uri,
      cacheKey,
      width: input.width,
      height: input.height,
    },
    ref: input.ref ?? null,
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
): TabPreviewSource | null {
  const entry = localStores.get(client)?.entries.get(tabId);
  if (!entry) return null;
  // If the Host now carries a *different* ref (e.g. captured on desktop after our local capture),
  // yield to the newer Host preview.
  if (hostPreviewRef && entry.ref && entry.ref !== hostPreviewRef) return null;
  return entry.source;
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
