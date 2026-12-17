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
  readonly generation: number | undefined;
  readonly documentKey: string | null;
  /** The Host ref this local capture was uploaded as, once known. */
  ref: string | null;
  /** Whether this entry's own upload attempt has settled (bound, skipped, or failed). */
  uploadSettled: boolean;
  /** The previous Host ref may remain visible until the upload reaches the catalog. */
  hostRef: string | null;
  /** Cache keys of superseded prior local captures on the same document still uploading. */
  readonly pendingUploadKeys: Set<string>;
  /** Exact Host refs returned by superseded uploads on the same document awaiting catalog echo. */
  readonly priorRefs: Set<string>;
  /** Catalog refs provisionally absorbed while local uploads were still on the wire. */
  readonly provisionalRefs: Set<string>;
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
  /** Explicit local DOM protection fence: suppresses late catalog echoes for this document until a fresh clean capture or navigation. */
  readonly withheld: Map<
    string,
    {
      readonly url: string | undefined;
      readonly origin: string | null;
      readonly generation: number | undefined;
    }
  >;
  readonly listeners: Map<string, Set<() => void>>;
}

const maxLocalEntries = 32;
const maxRecentRefs = 96;
const localStores = new WeakMap<HostClient, LocalPreviewStore>();
let localRevision = 0;

function urlOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function canStoreTabPreview(tab: Tab): boolean {
  return tab.state !== "unavailable" && (tab.kind !== "page" || tab.profile != null);
}

function storeOf(client: HostClient): LocalPreviewStore {
  let store = localStores.get(client);
  if (!store) {
    store = { entries: new Map(), refs: new Map(), withheld: new Map(), listeners: new Map() };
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
    readonly url?: string;
    readonly generation?: number | undefined;
    readonly documentKey?: string | null;
  },
): string | null {
  const { deploymentId, tabs } = client.getSnapshot();
  const tab = tabs?.get(tabId);
  if (tabs && (!tab || !canStoreTabPreview(tab))) {
    forgetLocalTabPreview(client, tabId);
    return null;
  }
  if (input.url !== undefined && tab && tab.url !== input.url) {
    return null;
  }
  if (
    input.generation !== undefined &&
    tab?.generation !== undefined &&
    tab.generation !== input.generation
  ) {
    return null;
  }
  const store = storeOf(client);
  const resolvedUrl = input.url ?? tab?.url;
  const resolvedProfileId = tab?.profile?.profileId;
  const resolvedGeneration = input.generation ?? tab?.generation;
  const resolvedDocumentKey = input.documentKey ?? null;
  const previous = store.entries.get(tabId);
  const sameDocument = Boolean(
    previous &&
    previous.deploymentId === deploymentId &&
    previous.url === resolvedUrl &&
    previous.profileId === resolvedProfileId &&
    previous.generation === resolvedGeneration &&
    previous.documentKey === resolvedDocumentKey,
  );
  const pendingUploadKeys = new Set<string>(sameDocument ? previous!.pendingUploadKeys : undefined);
  const priorRefs = new Set<string>(sameDocument ? previous!.priorRefs : undefined);
  const provisionalRefs = new Set<string>(sameDocument ? previous!.provisionalRefs : undefined);
  if (sameDocument && previous) {
    if (previous.ref !== null) {
      if (!provisionalRefs.delete(previous.ref) && previous.ref !== previous.hostRef) {
        priorRefs.add(previous.ref);
      }
    } else if (!previous.uploadSettled) {
      pendingUploadKeys.add(previous.source.cacheKey);
    }
    while (priorRefs.size > 8) {
      const oldest = priorRefs.values().next().value;
      if (oldest === undefined) break;
      priorRefs.delete(oldest);
    }
    while (pendingUploadKeys.size > 8) {
      const oldest = pendingUploadKeys.values().next().value;
      if (oldest === undefined) break;
      pendingUploadKeys.delete(oldest);
    }
  }
  const cacheKey = `${deploymentId ?? "local"}:${tabId}:local:${input.ref ?? ++localRevision}`;
  store.withheld.delete(tabId);
  store.entries.delete(tabId);
  store.entries.set(tabId, {
    source: {
      uri: input.uri,
      cacheKey,
      width: input.width,
      height: input.height,
    },
    deploymentId,
    url: resolvedUrl,
    profileId: resolvedProfileId,
    generation: resolvedGeneration,
    documentKey: resolvedDocumentKey,
    ref: input.ref ?? null,
    uploadSettled: input.ref !== undefined && input.ref !== null,
    hostRef: tab?.preview?.ref ?? null,
    pendingUploadKeys,
    priorRefs,
    provisionalRefs,
    origin: input.origin ?? null,
  });
  while (store.entries.size > maxLocalEntries) {
    const oldest = store.entries.keys().next().value;
    if (oldest === undefined) break;
    store.entries.delete(oldest);
    notify(store, oldest);
  }
  notify(store, tabId);
  return cacheKey;
}

function pendingUploadCapacity(entry: LocalPreviewEntry): number {
  return entry.pendingUploadKeys.size + (entry.ref === null && !entry.uploadSettled ? 1 : 0);
}

function reconcileProvisionalRefs(
  store: LocalPreviewStore,
  tabId: string,
  entry: LocalPreviewEntry,
): void {
  if (entry.provisionalRefs.size > pendingUploadCapacity(entry)) {
    store.entries.delete(tabId);
    notify(store, tabId);
  }
}

/** Records the canonical Host `ref` returned after uploading a local snapshot so we keep serving it without re-downloading. */
export function bindLocalTabPreviewRef(
  client: HostClient,
  tabId: string,
  preview: TabPreview,
  expectedCacheKey?: string | null,
): void {
  const store = localStores.get(client);
  const entry = store?.entries.get(tabId);
  if (!store || !entry) return;
  if (!expectedCacheKey || entry.source.cacheKey === expectedCacheKey) {
    entry.ref = preview.ref;
    entry.uploadSettled = true;
    entry.provisionalRefs.delete(preview.ref);
    reconcileProvisionalRefs(store, tabId, entry);
    return;
  }
  releaseLocalTabPreviewUpload(client, tabId, expectedCacheKey, preview.ref);
}

/**
 * Releases pending upload tracking when a local upload fails, is skipped, or finishes after
 * being superseded. When `uploadedRef` is supplied for an upload on the same document,
 * records its exact Host ref so its delayed catalog echo does not evict the newer local capture.
 */
export function releaseLocalTabPreviewUpload(
  client: HostClient,
  tabId: string,
  expectedCacheKey?: string | null,
  uploadedRef?: string | null,
): void {
  const store = localStores.get(client);
  const entry = store?.entries.get(tabId);
  if (!store || !entry) return;
  if (!expectedCacheKey || entry.source.cacheKey === expectedCacheKey) {
    entry.uploadSettled = true;
    if (
      uploadedRef &&
      !entry.provisionalRefs.delete(uploadedRef) &&
      uploadedRef !== entry.hostRef
    ) {
      entry.priorRefs.add(uploadedRef);
      while (entry.priorRefs.size > 8) {
        const oldest = entry.priorRefs.values().next().value;
        if (oldest === undefined) break;
        entry.priorRefs.delete(oldest);
      }
    }
    reconcileProvisionalRefs(store, tabId, entry);
    return;
  }
  const tracked = entry.pendingUploadKeys.delete(expectedCacheKey);
  if (!tracked) return;
  if (uploadedRef) {
    // If this ref was provisionally absorbed from the catalog while the upload was on the wire,
    // confirm it now; otherwise keep it in priorRefs until the delayed catalog echo arrives.
    if (!entry.provisionalRefs.delete(uploadedRef) && uploadedRef !== entry.hostRef) {
      entry.priorRefs.add(uploadedRef);
      while (entry.priorRefs.size > 8) {
        const oldest = entry.priorRefs.values().next().value;
        if (oldest === undefined) break;
        entry.priorRefs.delete(oldest);
      }
    }
  }
  // If more catalog refs were provisionally absorbed than remaining pending uploads can explain,
  // at least one absorbed ref was a foreign replacement: evict the local entry and notify readers.
  reconcileProvisionalRefs(store, tabId, entry);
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
    (entry.generation !== undefined &&
      tab?.generation !== undefined &&
      tab.generation !== entry.generation) ||
    (entry.origin !== null && currentOrigin !== undefined && currentOrigin !== entry.origin)
  ) {
    store?.entries.delete(tabId);
    return null;
  }
  if ((hostPreviewRef ?? null) !== entry.hostRef) {
    if (!hostPreviewRef) {
      store?.entries.delete(tabId);
      return null;
    }
    if (hostPreviewRef === entry.ref) {
      // Our own upload landed on the catalog.
      entry.hostRef = hostPreviewRef;
    } else if (entry.priorRefs.delete(hostPreviewRef)) {
      // An exact known superseded local upload landed after a newer local capture already bound.
      entry.hostRef = hostPreviewRef;
    } else if (pendingUploadCapacity(entry) > entry.provisionalRefs.size) {
      // An active or superseded local upload is still on the wire; provisionally absorb its
      // catalog echo and reconcile once the upload settles or fails.
      entry.provisionalRefs.add(hostPreviewRef);
      entry.hostRef = hostPreviewRef;
    } else {
      // Somebody else's replacement wins.
      store?.entries.delete(tabId);
      return null;
    }
  }
  // Refresh recency so eviction beyond maxLocalEntries is true LRU across reads and writes.
  if (store) {
    store.entries.delete(tabId);
    store.entries.set(tabId, entry);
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
): TabPreviewSource | "refresh" | "withheld" | null {
  const local = getLocalTabPreview(client, tabId, ref, origin);
  const store = localStores.get(client);
  const withheld = store?.withheld.get(tabId);
  if (withheld) {
    const currentGen = client.getSnapshot().tabs?.get(tabId)?.generation;
    const sameProtectedDocument =
      (withheld.url === undefined ? withheld.origin === origin : withheld.url === url) &&
      (withheld.generation === undefined ||
        currentGen === undefined ||
        withheld.generation === currentGen);
    if (sameProtectedDocument) {
      if (ref !== null) rememberRef(client, tabId, ref, origin, true, url);
      return local ?? "withheld";
    }
    store?.withheld.delete(tabId);
  }
  if (ref === null) return local;
  const previous = store?.refs.get(tabId);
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

/** A protected media or DOM event can arrive before the Host clears its catalog row or an in-flight upload lands. */
export function withholdTabPreview(
  client: HostClient,
  tabId: string,
  options?: { readonly untilCleanCapture?: boolean },
): void {
  const store = storeOf(client);
  const tab = client.getSnapshot().tabs?.get(tabId);
  const ref = tab?.preview?.ref ?? store.refs.get(tabId)?.ref;
  if (ref) rememberRef(client, tabId, ref, null, true);
  if (options?.untilCleanCapture) {
    store.withheld.delete(tabId);
    store.withheld.set(tabId, {
      url: tab?.url,
      origin: urlOrigin(tab?.url),
      generation: tab?.generation,
    });
    while (store.withheld.size > maxRecentRefs) {
      const oldest = store.withheld.keys().next().value;
      if (oldest === undefined) break;
      store.withheld.delete(oldest);
    }
  }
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
