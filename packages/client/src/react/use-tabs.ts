import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Tab, TabId, TabLayout } from "@opensteer/core";
import type { InstalledPluginView, PluginsInstalledFilter } from "@opensteer/protocol";
import { clientIssue, type ClientIssue } from "../feedback/client-issue.js";
import { normalizePluginsFilter, PluginsList, type PluginsListState } from "../host/apps.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { unwrapRpcResult } from "../host/host-session-client.js";
import { requestPageTab, type BrowserTabDestination } from "../host/agent-place-links.js";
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
 * The page a Request is about, from the tab list alone (see `requestPageTab`): its own tab,
 * or the only page of the task or agent that asks. Null for no Request, or when that is not one page.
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

const pluginsLists = new WeakMap<HostClient, Map<string, PluginsList>>();

function pluginsListKey(filter: PluginsInstalledFilter): string {
  return JSON.stringify([filter.hasPage ?? null, filter.deviceId ?? null, filter.query ?? null]);
}

/**
 * The person's installed plugins for one filter, shared by every view of this client; read only
 * while one is shown. Lists without a search query stay cached across unmounts; query-filtered
 * lists are dropped once unwatched.
 */
export function pluginsList(hostClient: HostClient, filter?: PluginsInstalledFilter): PluginsList {
  const normalized = normalizePluginsFilter(filter);
  const key = pluginsListKey(normalized);
  let byFilter = pluginsLists.get(hostClient);
  if (!byFilter) {
    byFilter = new Map();
    pluginsLists.set(hostClient, byFilter);
  }
  let list = byFilter.get(key);
  if (!list) {
    const store = hostSnapshotStore(hostClient);
    const evictOnEmpty = normalized.query !== undefined;
    let unanswered = 0;
    list = new PluginsList({
      client: hostClient,
      filter: normalized,
      revision: () => hostClient.getSnapshot().pluginsRevision + unanswered,
      subscribe: (listener) => {
        const stopSnapshot = store.subscribe(listener);
        const stopPlugins = hostClient.subscribePluginsChanged?.(() => undefined);
        const stopReached = onReached(hostClient, () => {
          if (list?.state.plugins && !list.state.error) return;
          unanswered += 1;
          listener();
        });
        return () => {
          stopSnapshot();
          stopPlugins?.();
          stopReached();
          if (evictOnEmpty && byFilter?.get(key) === list) byFilter.delete(key);
        };
      },
    });
    byFilter.set(key, list);
  }
  return list;
}

/**
 * Calls `listener` each time the Home is reached, the first time too. The plugin reads here are
 * sent whether it is or not, and only a later reconnect moves their revisions, so one asked of a
 * Home that was off, which failed or still hangs, is asked again then.
 */
function onReached(hostClient: HostClient, listener: () => void): () => void {
  const { connection } = hostClient;
  let reached = connection.getSnapshot().readyRevision;
  return connection.subscribe(() => {
    const now = connection.getSnapshot().readyRevision;
    if (now === reached) return;
    reached = now;
    listener();
  });
}

export interface UsePluginsListOptions extends PluginsInstalledFilter {
  /** `false` keeps what was read without reading again, as for a screen out of view. */
  readonly enabled?: boolean;
}

/**
 * Installed plugins (`plugins.installed.list`): all of them, or those with a page, on one computer
 * or by name. Rereads on `host.plugins-changed` and reconnect.
 */
export function usePluginsList(
  hostClient: HostClient,
  options?: UsePluginsListOptions,
): {
  readonly list: PluginsList;
  readonly state: PluginsListState;
} {
  const hasPage = options?.hasPage;
  const deviceId = options?.deviceId;
  const query = options?.query?.trim() || undefined;
  const enabled = options?.enabled ?? true;
  const list = useMemo(
    () =>
      pluginsList(hostClient, {
        ...(hasPage !== undefined ? { hasPage } : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
        ...(query !== undefined ? { query } : {}),
      }),
    [hostClient, hasPage, deviceId, query],
  );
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

interface InFlightPluginRead {
  readonly revision: string;
  readonly promise: Promise<InstalledPluginView>;
}

const inFlightPluginReads = new WeakMap<HostClient, Map<string, InFlightPluginRead>>();

function pluginRecordRevision(snapshot: HostSnapshot, pluginId: string | null): string {
  if (pluginId === null) return "none";
  if (snapshot.pluginRecordVersions !== undefined && snapshot.pluginsResyncRevision !== undefined) {
    return `${snapshot.pluginsResyncRevision}:${snapshot.pluginRecordVersions[pluginId] ?? 0}`;
  }
  return String(snapshot.pluginsRevision);
}

/**
 * One plugin's detail (`plugins.get`), read when shown and again only when that plugin's record
 * changes or on reconnect. Concurrent in-flight readers of the same `(hostClient, pluginId)` at
 * the same revision share one RPC, while later mounts after settlement read fresh. A temporary
 * refresh failure keeps the last answer.
 */
export function usePlugin(
  hostClient: HostClient | null,
  pluginId: string | null,
): {
  readonly plugin: InstalledPluginView | null;
  readonly error: ClientIssue | null;
  readonly retry: () => void;
} {
  const store = hostClient ? hostSnapshotStore(hostClient) : null;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!store || !hostClient) return noPluginSubscription();
      const stopSnapshot = store.subscribe(listener);
      const stopPlugins =
        pluginId !== null ? hostClient.subscribePluginsChanged?.(() => undefined) : undefined;
      return () => {
        stopSnapshot();
        stopPlugins?.();
      };
    },
    [hostClient, pluginId, store],
  );
  const readRevision = useCallback(
    () => (hostClient ? pluginRecordRevision(hostClient.getSnapshot(), pluginId) : "none"),
    [hostClient, pluginId],
  );
  const revision = useSyncExternalStore(subscribe, readRevision, readRevision);
  const [read, setRead] = useState<{
    readonly client: HostClient;
    readonly pluginId: string;
    readonly plugin: InstalledPluginView | null;
    readonly error: ClientIssue | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    if (!hostClient || pluginId === null) return;
    setRead((held) =>
      held?.client === hostClient && held.pluginId === pluginId && held.error
        ? { ...held, error: null }
        : held,
    );
    setAttempt((value) => value + 1);
  }, [hostClient, pluginId]);
  useEffect(() => {
    if (!hostClient || pluginId === null) return;
    let current = true;
    let byPlugin = inFlightPluginReads.get(hostClient);
    if (!byPlugin) {
      byPlugin = new Map();
      inFlightPluginReads.set(hostClient, byPlugin);
    }
    const asked = `${revision}#${attempt}`;
    const existing = byPlugin.get(pluginId);
    let entry: InFlightPluginRead;
    if (existing && existing.revision === asked) {
      entry = existing;
    } else {
      const promise = Promise.resolve()
        .then(() => hostClient.rpc["plugins.get"]({ pluginId }))
        .then(unwrapRpcResult);
      entry = { revision: asked, promise };
      byPlugin.set(pluginId, entry);
      const cleanup = () => {
        if (byPlugin?.get(pluginId) === entry) byPlugin.delete(pluginId);
      };
      void promise.then(cleanup, cleanup);
    }
    void entry.promise.then(
      (plugin) => current && setRead({ client: hostClient, pluginId, plugin, error: null }),
      (reason: unknown) => {
        if (!current) return;
        setRead((held) => {
          const plugin =
            held?.client === hostClient && held.pluginId === pluginId ? held.plugin : null;
          const error = clientIssue(reason, {
            operation: plugin ? "refresh" : "read",
            label: "this plugin",
          });
          return {
            client: hostClient,
            pluginId,
            plugin: error?.code === "access-lost" || error?.code === "sign-in" ? null : plugin,
            error,
          };
        });
      },
    );
    return () => {
      current = false;
    };
  }, [hostClient, pluginId, revision, attempt]);
  const result = read?.client === hostClient && read?.pluginId === pluginId ? read : null;
  const unanswered = pluginId !== null && (!result || !!result.error);
  useEffect(
    () => (hostClient && unanswered ? onReached(hostClient, retry) : undefined),
    [hostClient, retry, unanswered],
  );
  return { plugin: result?.plugin ?? null, error: result?.error ?? null, retry };
}

const noPluginSubscription = () => () => undefined;
