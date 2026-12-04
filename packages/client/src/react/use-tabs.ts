import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type {
  App,
  AppId,
  AppUiSlot,
  Tab,
  TabId,
  TabLayout,
  UiSurfaceBinding,
} from "@opensteer/core";
import { homeFailureText } from "../host/failure-text.js";
import { AppsList, type AppsListState } from "../host/apps.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import {
  requestPageTab,
  threadAgentPlace,
  type BrowserTabDestination,
  type ThreadAgentPlace,
} from "../host/agent-place-links.js";
import { hostSnapshotStore } from "../host/host-snapshot-store.js";
import type { PlaceListSource } from "../host/places.js";
import type { TabStrip } from "../host/tab-strip.js";
import { useHostSelector } from "./use-host-snapshot.js";

/** The one layout order every surface draws; changes only with structure, never a title. */
export function useTabStrip(hostClient: HostClient): TabStrip {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback(
    (listener: () => void) => tabs.subscribeStructure(listener),
    [tabs],
  );
  const get = useCallback(() => tabs.strip, [tabs]);
  return useSyncExternalStore(subscribe, get, get);
}

export function useTabLayout(hostClient: HostClient): TabLayout {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback(
    (listener: () => void) => tabs.subscribeStructure(listener),
    [tabs],
  );
  const get = useCallback(() => tabs.layout, [tabs]);
  return useSyncExternalStore(subscribe, get, get);
}

/** One tab's row; rerenders only when that row changes. */
export function useTab(hostClient: HostClient, tabId: string | null): Tab | undefined {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback(
    (listener: () => void) =>
      tabId === null ? () => {} : tabs.subscribeTab(tabId as TabId, listener),
    [tabs, tabId],
  );
  const get = useCallback(
    () => (tabId === null ? undefined : tabs.get(tabId as TabId)),
    [tabs, tabId],
  );
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * The page, Mac app or phone screen a task's agent is working in now; the same object
 * returns while that place and its name stay the same.
 */
export function useThreadAgentPlace(
  hostClient: HostClient,
  threadId: string | null,
): ThreadAgentPlace | null {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback((listener: () => void) => tabs.subscribe(listener), [tabs]);
  const held = useMemo(() => ({ current: null as ThreadAgentPlace | null }), [threadId, tabs]);
  const get = useCallback(() => {
    const next = threadId === null ? null : threadAgentPlace({ tabs }, threadId);
    const last = held.current;
    if (
      next === null ||
      last === null ||
      next.tabId !== last.tabId ||
      next.kind !== last.kind ||
      next.title !== last.title
    )
      held.current = next;
    return held.current;
  }, [held, tabs, threadId]);
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * The page a Request is about, from the tab list alone (see `requestPageTab`): its own tab,
 * or its task's only page. Null for no Request, or when that is not one page.
 */
export function useRequestPageTab(
  hostClient: HostClient,
  request: Parameters<typeof requestPageTab>[1] | null,
): BrowserTabDestination | null {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback(
    (listener: () => void) => tabs?.subscribe(listener) ?? (() => {}),
    [tabs],
  );
  const held = useMemo(() => ({ current: null as BrowserTabDestination | null }), [request, tabs]);
  const get = useCallback(() => {
    const next = request === null || !tabs ? null : requestPageTab({ tabs }, request);
    if (next?.tabId !== held.current?.tabId) held.current = next;
    return held.current;
  }, [held, request, tabs]);
  return useSyncExternalStore(subscribe, get, get);
}

const selectBrowserProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;

/**
 * The tab list and the profiles its pages browse as: a new source only when the profiles change.
 * Each view reads the tabs it draws from it with `useTabRead`.
 */
export function useTabSource(hostClient: HostClient): PlaceListSource {
  const tabs = hostClient.getSnapshot().tabs;
  const browserProfiles = useHostSelector(hostClient, selectBrowserProfiles);
  return useMemo(() => ({ tabs, browserProfiles }), [tabs, browserProfiles]);
}

/**
 * What a view draws of the tab list, read again on each tab change and kept while `isEqual` finds
 * it the same: the view redraws when a tab it draws changes, whichever tabs those are, and never
 * for another.
 */
export function useTabRead<Value>(
  source: PlaceListSource,
  read: (source: PlaceListSource) => Value,
  isEqual: (previous: Value, next: Value) => boolean,
): Value {
  const held = useRef<{ readonly value: Value } | null>(null);
  const { tabs } = source;
  const subscribe = useCallback((listener: () => void) => tabs.subscribe(listener), [tabs]);
  const get = useCallback(() => {
    const next = read(source);
    if (held.current && isEqual(held.current.value, next)) return held.current.value;
    held.current = { value: next };
    return next;
  }, [isEqual, read, source]);
  return useSyncExternalStore(subscribe, get, get);
}

/** Whether the catalog still lacks rows the stream will bring. */
export function useTabsSyncing(hostClient: HostClient): boolean {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback((listener: () => void) => tabs.subscribe(listener), [tabs]);
  const get = useCallback(() => tabs.syncing, [tabs]);
  return useSyncExternalStore(subscribe, get, get);
}

const appsLists = new WeakMap<HostClient, AppsList>();
/** The person's apps, shared by every view of this client; read only while one is shown. */
export function appsList(hostClient: HostClient): AppsList {
  let list = appsLists.get(hostClient);
  if (!list) {
    const store = hostSnapshotStore(hostClient);
    list = new AppsList({
      client: hostClient,
      revision: () => hostClient.getSnapshot().appsRevision,
      subscribe: (listener) => store.subscribe(listener),
    });
    appsLists.set(hostClient, list);
  }
  return list;
}
/** `enabled` false keeps what was read without reading again, as for a screen out of view. */
export function useAppsList(
  hostClient: HostClient,
  enabled = true,
): {
  readonly list: AppsList;
  readonly state: AppsListState;
} {
  const list = useMemo(() => appsList(hostClient), [hostClient]);
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? list.subscribe(listener) : () => {}),
    [enabled, list],
  );
  const get = useCallback(() => list.state, [list]);
  return { list, state: useSyncExternalStore(subscribe, get, get) };
}

/** Changes with any tab change; for views deriving from many rows at once. */
export function useTabsRevision(hostClient: HostClient): number {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback((listener: () => void) => tabs.subscribe(listener), [tabs]);
  const get = useCallback(() => tabs.revision, [tabs]);
  return useSyncExternalStore(subscribe, get, get);
}

interface InFlightAppRead {
  readonly revision: string;
  readonly promise: Promise<App>;
}

const inFlightAppReads = new WeakMap<HostClient, Map<AppId, InFlightAppRead>>();

function appRecordRevision(snapshot: HostSnapshot, appId: AppId | null): string {
  if (appId === null) return "none";
  if (snapshot.appRecordVersions !== undefined && snapshot.appsResyncRevision !== undefined) {
    return `${snapshot.appsResyncRevision}:${snapshot.appRecordVersions[appId] ?? 0}`;
  }
  return String(snapshot.appsRevision);
}

/**
 * One app's record, read when shown and again only when that app's record changes or on reconnect.
 * Concurrent in-flight readers of the same `(hostClient, appId)` at the same revision share one
 * RPC, while later mounts after settlement read fresh. Null until the first read lands or if it
 * fails; a failed reread keeps the last answer.
 */
export function useApp(hostClient: HostClient | null, appId: AppId | null): App | null {
  const store = hostClient ? hostSnapshotStore(hostClient) : null;
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : noUiSurfaceSubscription()),
    [store],
  );
  const readRevision = useCallback(
    () => (hostClient ? appRecordRevision(hostClient.getSnapshot(), appId) : "none"),
    [hostClient, appId],
  );
  const revision = useSyncExternalStore(subscribe, readRevision, readRevision);
  const [read, setRead] = useState<{
    readonly client: HostClient;
    readonly appId: AppId;
    readonly app: App | null;
  } | null>(null);
  useEffect(() => {
    if (!hostClient || appId === null) return;
    let current = true;
    let byApp = inFlightAppReads.get(hostClient);
    if (!byApp) {
      byApp = new Map();
      inFlightAppReads.set(hostClient, byApp);
    }
    const existing = byApp.get(appId);
    let entry: InFlightAppRead;
    if (existing && existing.revision === revision) {
      entry = existing;
    } else {
      // A client that cannot answer for the app leaves it unread, as a failed read does.
      const promise = Promise.resolve().then(() => hostClient.getApp(appId));
      entry = { revision, promise };
      byApp.set(appId, entry);
      const cleanup = () => {
        if (byApp?.get(appId) === entry) byApp.delete(appId);
      };
      void promise.then(cleanup, cleanup);
    }
    void entry.promise.then(
      (app) => current && setRead({ client: hostClient, appId, app }),
      () =>
        current &&
        setRead((held) =>
          held?.client === hostClient && held.appId === appId
            ? held
            : { client: hostClient, appId, app: null },
        ),
    );
    return () => {
      current = false;
    };
  }, [appId, hostClient, revision]);
  return hostClient && read?.client === hostClient && read.appId === appId ? read.app : null;
}

export interface UiSurfacesHook {
  readonly available: boolean;
  readonly surfaces: readonly UiSurfaceBinding[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly pendingSlot: AppUiSlot | null;
  bind(slot: AppUiSlot, appId: AppId): Promise<boolean>;
  reset(slot: AppUiSlot): Promise<boolean>;
  reload(): void;
}

const noUiSurfaceSubscription = () => () => undefined;
const emptyUiSurfaces: readonly UiSurfaceBinding[] = [];

/**
 * The owner's bound UI surfaces (`home`, `sidebar`), refreshed whenever `appsSurfacesRevision`
 * changes (falling back to `appsRevision` for snapshots that omit it) or after `bind`/`reset`.
 * Returns empty with no RPC calls on Hosts that do not advertise `programmable-apps-v1`.
 */
export function useUiSurfaces(hostClient: HostClient | null, enabled = true): UiSurfacesHook {
  const hasSnapshot =
    hostClient !== null &&
    typeof hostClient.getSnapshot === "function" &&
    typeof hostClient.subscribe === "function";
  const store = hasSnapshot ? hostSnapshotStore(hostClient) : null;
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(listener) : noUiSurfaceSubscription()),
    [store],
  );
  const available = useSyncExternalStore(
    subscribe,
    () => (hasSnapshot ? hostClient.getSnapshot().programmableAppsAvailable === true : false),
    () => (hasSnapshot ? hostClient.getSnapshot().programmableAppsAvailable === true : false),
  );
  const surfacesRevision = useSyncExternalStore(
    subscribe,
    () => {
      if (!hasSnapshot) return 0;
      const snapshot = hostClient.getSnapshot();
      return snapshot.appsSurfacesRevision ?? snapshot.appsRevision;
    },
    () => {
      if (!hasSnapshot) return 0;
      const snapshot = hostClient.getSnapshot();
      return snapshot.appsSurfacesRevision ?? snapshot.appsRevision;
    },
  );
  const [surfaces, setSurfaces] = useState<readonly UiSurfaceBinding[]>(emptyUiSurfaces);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingSlot, setPendingSlot] = useState<AppUiSlot | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const requestSeqRef = useRef(0);

  const canRead = Boolean(enabled && available && hostClient?.listUiSurfaces);

  useEffect(() => {
    if (!canRead || !hostClient?.listUiSurfaces) {
      requestSeqRef.current += 1;
      setSurfaces((prev) => (prev.length === 0 ? prev : emptyUiSurfaces));
      setLoading(false);
      setError(null);
      return;
    }
    let active = true;
    const seq = ++requestSeqRef.current;
    setLoading(true);
    void hostClient.listUiSurfaces().then(
      (list) => {
        if (!active || seq !== requestSeqRef.current) return;
        setSurfaces(list);
        setLoading(false);
        setError(null);
      },
      (err) => {
        if (!active || seq !== requestSeqRef.current) return;
        setLoading(false);
        setError(homeFailureText(err, "Couldn't load custom UI surfaces."));
      },
    );
    return () => {
      active = false;
    };
  }, [canRead, hostClient, surfacesRevision, reloadTick]);

  const bind = useCallback(
    async (slot: AppUiSlot, appId: AppId): Promise<boolean> => {
      if (!hostClient?.bindUiSurface) return false;
      const seq = ++requestSeqRef.current;
      setPendingSlot(slot);
      setError(null);
      try {
        const next = await hostClient.bindUiSurface(slot, appId);
        if (seq === requestSeqRef.current) setSurfaces(next);
        return true;
      } catch (err) {
        if (seq === requestSeqRef.current)
          setError(homeFailureText(err, "Couldn't apply this app to the UI surface."));
        return false;
      } finally {
        setPendingSlot(null);
      }
    },
    [hostClient],
  );

  const reset = useCallback(
    async (slot: AppUiSlot): Promise<boolean> => {
      if (!hostClient?.resetUiSurface) return false;
      const seq = ++requestSeqRef.current;
      setPendingSlot(slot);
      setError(null);
      try {
        const next = await hostClient.resetUiSurface(slot);
        if (seq === requestSeqRef.current) setSurfaces(next);
        return true;
      } catch (err) {
        if (seq === requestSeqRef.current)
          setError(homeFailureText(err, "Couldn't reset this UI surface."));
        return false;
      } finally {
        setPendingSlot(null);
      }
    },
    [hostClient],
  );

  const reload = useCallback(() => setReloadTick((tick) => tick + 1), []);

  return {
    available: canRead,
    surfaces,
    loading,
    error,
    pendingSlot,
    bind,
    reset,
    reload,
  };
}
