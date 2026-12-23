import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  createHostSelection,
  hostSnapshotStore,
  workspaceBrowsers,
  machineSelfRunnerId,
  openableUrl,
  type DeviceTabs,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import type { LocalTabDescriptor } from "@opensteer/protocol/tabs";
import {
  BrowserProfileIdSchema,
  createLocalTabId,
  deriveBrowserSecurityState,
  DeviceIdSchema,
  RunnerIdSchema,
  tabLayoutIds,
  tabsMaxPerMutation,
  type Tab,
  type TabId,
  type TabTarget,
} from "@opensteer/core";
import type { PhoneBrowserManager, OpenLocalTabInput } from "../phone-browser/manager.js";

const bindings = new WeakMap<
  HostClient,
  {
    readonly deploymentId: string;
    readonly manager: PhoneBrowserManager;
    readonly starting: Set<TabId>;
    /**
     * Pages opened again here from a tab's row, by the generation it had: the Home's count of that
     * tab's closings. A tab opened here is in its first.
     */
    readonly reopened: Map<TabId, number>;
    /** Tabs of this phone the Home opens: ones the phone refused, or whose page closed itself. */
    readonly leftToHome: Set<TabId>;
    readonly watched: Map<TabId, () => void>;
    readonly closeReceipts: Map<TabId, () => void>;
  }
>();

const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const emptyProfileIds: ReadonlySet<string> = new Set();

export function useLocalBrowserRunner(client: HostClient): string | null {
  const read = () => bindings.get(client)?.manager.runnerId ?? null;
  return useSyncExternalStore(subscribe, read, read);
}

const selectBrowsing = (snapshot: HostSnapshot) => snapshot.browserAvailable;

/** Whether a page can open: in a browser the Home reaches, or in this phone's own without it. */
export function useBrowsing(client: HostClient): boolean {
  const own = useLocalBrowserRunner(client) !== null;
  return useHostSelector(client, selectBrowsing) || own;
}

export function localBrowserProfileIds(client: HostClient): ReadonlySet<string> {
  return bindings.get(client)?.manager.readyLocalProfileIds?.() ?? emptyProfileIds;
}

export function useLocalBrowserProfiles(client: HostClient): ReadonlySet<string> {
  const read = () => localBrowserProfileIds(client);
  return useSyncExternalStore(subscribe, read, read);
}

function sameTabIgnoringProgress(left: Tab | undefined, right: Tab | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftKeys = Object.keys(left) as (keyof Tab)[];
  const rightKeys = Object.keys(right) as (keyof Tab)[];
  if (leftKeys.length !== rightKeys.length) {
    // Allow only the optional `progress` key presence difference.
    for (const key of leftKeys) {
      if (key !== "progress" && !Object.is(left[key], right[key])) return false;
    }
    for (const key of rightKeys) {
      if (key !== "progress" && !Object.is(left[key], right[key])) return false;
    }
    return true;
  }
  for (const key of leftKeys) {
    if (key === "progress") continue;
    if (!Object.is(left[key], right[key])) return false;
  }
  return true;
}

/**
 * Reads a tab row while ignoring rapid fractional `progress`-only patches so screens and browser
 * chrome skip re-rendering on loading ticks.
 */
export function useTabChrome(hostClient: HostClient, tabId: string | null): Tab | undefined {
  const tabs =
    typeof hostClient.getSnapshot === "function" ? hostClient.getSnapshot()?.tabs : undefined;
  const held = useRef<{ readonly tabId: string | null; readonly value: Tab | undefined }>({
    tabId: null,
    value: undefined,
  });
  const subscribe = useCallback(
    (listener: () => void) =>
      tabId === null || typeof tabs?.subscribeTab !== "function"
        ? () => {}
        : tabs.subscribeTab(tabId as TabId, listener),
    [tabs, tabId],
  );
  const get = useCallback(() => {
    const next = tabId === null || !tabs ? undefined : tabs.get(tabId as TabId);
    if (held.current.tabId === tabId && sameTabIgnoringProgress(held.current.value, next)) {
      return held.current.value;
    }
    held.current = { tabId, value: next };
    return next;
  }, [tabs, tabId]);
  return useSyncExternalStore(subscribe, get, get);
}

/** Reads only the loading progress scalar of a tab row for leaf progress indicators. */
export function useTabProgress(hostClient: HostClient, tabId: string | null): number | null {
  const tabs =
    typeof hostClient.getSnapshot === "function" ? hostClient.getSnapshot()?.tabs : undefined;
  const subscribe = useCallback(
    (listener: () => void) =>
      tabId === null || typeof tabs?.subscribeTab !== "function"
        ? () => {}
        : tabs.subscribeTab(tabId as TabId, listener),
    [tabs, tabId],
  );
  const get = useCallback(
    () => (tabId === null || !tabs ? null : (tabs.get(tabId as TabId)?.progress ?? null)),
    [tabs, tabId],
  );
  return useSyncExternalStore(subscribe, get, get);
}

const pageKey = ({ progress: _progress, ...page }: LocalTabDescriptor) => JSON.stringify(page);

function computer(client: HostClient, manager: PhoneBrowserManager): Tab["computer"] {
  const { machines, tabs } = client.getSnapshot();
  const machine = machines.find((device) => machineSelfRunnerId(device) === manager.runnerId);
  return {
    computerId: DeviceIdSchema.parse(machine?.id ?? tabs.deviceTabs?.deviceId ?? manager.runnerId),
    name: machine?.name ?? "This phone",
  };
}

function pageRow(
  client: HostClient,
  manager: PhoneBrowserManager,
  tabId: TabId,
  profileId: string | null,
  url: string,
): Tab {
  const profile = client.getSnapshot().browserProfiles.find(({ id }) => id === profileId);
  const now = new Date().toISOString();
  return {
    tabId,
    kind: "page",
    computer: computer(client, manager),
    state: "open",
    title: "",
    url,
    groupId: null,
    openedBy: "person",
    usedBy: [],
    profile:
      profileId === null
        ? null
        : { profileId: BrowserProfileIdSchema.parse(profileId), name: profile?.name ?? "Profile" },
    createdAt: now,
    updatedAt: now,
  };
}

const viewUrl = (
  view: NonNullable<ReturnType<PhoneBrowserManager["getTabPresentation"]>>,
  fallback?: string,
) =>
  view.pendingUrl ??
  view.navigationError?.failedUrl ??
  (view.loading && view.url === "about:blank" ? fallback : undefined) ??
  view.url;

/** Publish the native tab before following a popup, even before the manager's sync microtask. */
export function publishLocalTab(
  client: HostClient,
  manager: PhoneBrowserManager,
  tabId: TabId,
  afterTabId?: TabId,
): void {
  const tab = manager.getTabPresentation(tabId);
  if (!tab || outlived(client, tabId)) return;
  const { tabs } = client.getSnapshot();
  tabs.useDeviceTabs({ runnerId: manager.runnerId });
  const existing = tabs.get(tabId);
  const url = viewUrl(tab, existing?.url);
  // A page with no title yet keeps the tab's title.
  const title = tab.title || existing?.title || "";
  const live = {
    state: "open" as const,
    loading: tab.loading,
    pendingUrl: tab.pendingUrl,
    navigationError: tab.navigationError,
    security: tab.security,
    history: tab.history ?? undefined,
    residency: tab.residency,
    ...(existing && existing.url !== url ? { preview: null } : {}),
  };
  if (existing) {
    tabs.updateDeviceTabs((d) =>
      d.note(tabId, url, title, existing, pageGeneration(client, tabId)),
    );
    if (!(Object.keys(live) as (keyof typeof live)[]).some((k) => existing[k] !== live[k])) return;
  } else {
    const row = {
      ...pageRow(client, manager, tabId, tab.profileId ?? null, url),
      ...live,
      url,
      title,
    };
    tabs.updateDeviceTabs((d) => d.open(row, afterTabId));
  }
  client.patchLocalTab(tabId, live);
}

const pageGeneration = (client: HostClient, tabId: TabId) =>
  bindings.get(client)?.reopened.get(tabId) ?? 1;

/** The page here is of a tab that is gone: closed here, closed on Home, or reopened elsewhere. */
function outlived(client: HostClient, tabId: TabId): boolean {
  const { tabs } = client.getSnapshot();
  const rec = tabs.deviceTabs?.records.get(tabId);
  const now = rec?.tab.generation ?? tabs.get(tabId)?.generation;
  return (
    rec?.closed === true ||
    (now !== undefined && now > pageGeneration(client, tabId)) ||
    (bindings.get(client)?.watched.has(tabId) === true && !rec)
  );
}

/** Device-owned pages work without an agent channel even on a connected phone. */
export function deviceOwnsTab(client: HostClient, tabId: TabId): boolean {
  const b = bindings.get(client);
  return !!b && (b.starting.has(tabId) || b.watched.has(tabId));
}

export const localTabStarting = (client: HostClient, tabId: TabId) =>
  bindings.get(client)?.starting.has(tabId) === true;

/** Whether this phone keeps a listed tab's page and nothing of it runs, as after a relaunch. */
function keepsPageAtRest(client: HostClient, tab: Tab): boolean {
  const binding = bindings.get(client);
  if (!binding || tab.kind !== "page") return false;
  const { manager, starting } = binding;
  const { computerId } = tab.computer;
  return (
    // A tab opened without the Home names this phone's Runner, for want of its device.
    (computerId === manager.runnerId || computerId === computer(client, manager).computerId) &&
    (tab.profile ? manager.readyLocalProfileIds().has(tab.profile.profileId) : opened(tab)) &&
    // A closed tab's row can stay on screen for a moment.
    client.getSnapshot().tabs.strip.ordered.includes(tab.tabId) &&
    !starting.has(tab.tabId) &&
    !manager.getTabPresentation(tab.tabId)
  );
}

const opensOwnPage = (client: HostClient, tab: Tab) =>
  !bindings.get(client)?.leftToHome.has(tab.tabId) && keepsPageAtRest(client, tab);

/** A Guest page an agent opened is that agent's own, and never joins the person's. */
const opened = (tab: Tab): boolean => tab.openedBy === "person" && tab.usedBy.length === 0;

/** Opens the page of a tab this phone keeps from its row alone: no Home, and no connection. */
export function reopenOnPhone(client: HostClient, tab: Tab): void {
  const binding = bindings.get(client);
  const { user, tabs } = client.getSnapshot();
  if (!binding || !user || !opensOwnPage(client, tab)) return;
  const { leftToHome, manager, reopened, starting } = binding;
  const { tabId } = tab;
  const url = tab.url ?? "about:blank";
  const gen = tab.generation ?? 1;
  const settle = () => starting.delete(tabId) && bindings.get(client) === binding;
  starting.add(tabId);
  reopened.set(tabId, gen);
  tabs.updateDeviceTabs((d) => d.note(tabId, url, tab.title, tab, gen));
  const identity = tab.profile
    ? { kind: "profile" as const, profileId: tab.profile.profileId }
    : { kind: "guest" as const, ownerId: user.id };
  void manager.openLocalTab({ tabId, url, reopen: true, identity }).then(
    () => {
      if (settle()) publishLocalTab(client, manager, tabId);
    },
    () => {
      if (!settle()) return;
      reopened.delete(tabId);
      leftToHome.add(tabId);
      tabs.releaseLocalTab(tabId);
    },
  );
  client.patchLocalTab(tabId, {
    state: "open",
    loading: true,
    pendingUrl: url,
    navigationError: null,
    residency: "starting",
  });
}

/** Whether a listed tab's page opens on this phone, with a Home or without one. */
export function useOpensHere(client: HostClient, tab: Tab | undefined): boolean {
  useLocalBrowserProfiles(client);
  return tab !== undefined && opensOwnPage(client, tab);
}

/** Keeps a shown tab of this phone on this phone. Answers while its page is about to open here. */
export function useOwnPage(client: HostClient, tab: Tab, shown: boolean): boolean {
  const own = useOpensHere(client, tab) && shown;
  useLayoutEffect(() => {
    if (own) reopenOnPhone(client, tab);
  }, [client, own, tab]);
  return own;
}

/** Resolve only explicit phone placements. A Guest link without a computer targets Home. */
export function openOnPhone(
  client: HostClient,
  target: TabTarget,
  options: { readonly openerTabId?: TabId } = {},
) {
  const binding = bindings.get(client);
  if (!binding || target.kind !== "page") return null;
  const { manager, starting } = binding;
  const snapshot = client.getSnapshot();
  if (snapshot.deploymentId !== binding.deploymentId || snapshot.session !== "authenticated")
    return null;
  return workspaceBrowsers(client)
    .forTarget(target)
    .openLocal(
      target,
      {
        platform: "phone",
        runnerId: manager.runnerId,
        localProfileIds: manager.readyLocalProfileIds?.() ?? emptyProfileIds,
        get computerId() {
          return computer(client, manager).computerId;
        },
      },
      () => {
        const identity: OpenLocalTabInput["identity"] | null =
          "profileId" in target
            ? { kind: "profile", profileId: target.profileId }
            : snapshot.user
              ? { kind: "guest", ownerId: snapshot.user.id }
              : null;
        if (!identity) return null;
        const tabId = createLocalTabId();
        starting.add(tabId);
        const opened = manager.openLocalTab({
          tabId,
          identity,
          url: target.url,
          ...options,
          ...(target.viewport ? { viewport: target.viewport } : {}),
        });
        const live = {
          pendingUrl: target.url,
          loading: true,
          residency: "starting" as const,
          security: deriveBrowserSecurityState(target.url),
        };
        const profileId = "profileId" in target ? target.profileId : null;
        snapshot.tabs.updateDeviceTabs((d) =>
          d.open(
            { ...pageRow(client, manager, tabId, profileId, target.url), ...live },
            options.openerTabId,
          ),
        );
        client.patchLocalTab(tabId, live);
        return {
          tabId,
          opened: opened.then(
            () => {
              starting.delete(tabId);
              if (bindings.get(client) === binding) publishLocalTab(client, manager, tabId);
            },
            (error: unknown) => {
              if (starting.delete(tabId) && bindings.get(client) === binding) {
                snapshot.tabs.updateDeviceTabs((d) => d.discard(tabId));
                throw error;
              }
            },
          ),
        };
      },
    );
}

export function closeOnPhone(client: HostClient, tabId: TabId): Promise<void> | null {
  const binding = bindings.get(client);
  if (!binding) return null;
  const { manager, deploymentId, reopened, starting } = binding;
  const { tabs } = client.getSnapshot();
  const tab = tabs.get(tabId);
  const atRest = tab !== undefined && keepsPageAtRest(client, tab);
  const opening = starting.delete(tabId);
  if (!atRest && !opening && !manager.localPresentation(deploymentId, tabId)) return null;
  // Let go before its page was made, a new tab was never anywhere.
  const never = !reopened.delete(tabId) && opening && !manager.getTabPresentation(tabId);
  const closed = manager.closeLocalTab(tabId);
  const rec = tabs.deviceTabs?.records.get(tabId);
  const view = !never && !tab && !rec ? manager.getTabPresentation(tabId) : null;
  const row =
    tab ?? rec?.tab ?? (view && pageRow(client, manager, tabId, view.profileId ?? null, view.url));
  tabs.updateDeviceTabs((d) => (never ? d.discard(tabId) : row ? d.close(tabId, row) : undefined));
  return closed;
}

/** The Host can reopen a saved tab only once it has recorded that tab's close. */
export function onLocalCloseSynced(client: HostClient, tabId: TabId, listener: () => void) {
  const receipts = bindings.get(client)?.closeReceipts;
  receipts?.set(tabId, listener);
  return () => {
    if (receipts?.get(tabId) === listener) receipts.delete(tabId);
  };
}

const selectSyncWatch = (s: HostSnapshot) =>
  `${s.connection === "connected"}:${
    !s.tabCloseGenerationAvailable &&
    s.browserProfiles !== undefined &&
    s.loadedResources?.includes("browser-profile") === true
  }:${s.tabs !== undefined}`;

/** One sender per phone. Each batch is built after the previous answer has been applied. */
export function bindLocalTabs(
  client: HostClient,
  deploymentId: string,
  manager: PhoneBrowserManager,
): () => void {
  const watched = new Map<TabId, () => void>();
  const closeReceipts = new Map<TabId, () => void>();
  const leftToHome = new Set<TabId>();
  const starting = new Set<TabId>();
  const reopened = new Map<TabId, number>();
  const binding = { deploymentId, manager, starting, leftToHome, reopened, watched, closeReceipts };
  bindings.set(client, binding);
  for (const listener of listeners) listener();
  const current = () => bindings.get(client) === binding;
  const store = client.getSnapshot().tabs;
  const records = store.useDeviceTabs({ runnerId: manager.runnerId });
  let connected = false;
  let dirty = false;
  let inFlight: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 0;
  const reported = new Map<
    TabId,
    { readonly key: string; readonly url?: string; readonly title?: string }
  >();
  const seenHome = new Map<
    TabId,
    { readonly row: Tab; readonly homeTag: string; readonly recTag: string }
  >();
  const acknowledged = new Set<TabId>();
  const closing = new Map<TabId, Promise<void>>();
  const tag = (t: { url?: string | undefined; title: string }) => `${t.url ?? ""}\0${t.title}`;
  const markReported = (t: LocalTabDescriptor) =>
    reported.set(t.tabId, { key: pageKey(t), url: t.url, title: t.title });
  const recordDescriptor = (
    rec: NonNullable<ReturnType<DeviceTabs["records"]["get"]>>,
    live?: LocalTabDescriptor,
  ): LocalTabDescriptor => ({
    ...(live ?? { tabId: rec.tab.tabId, profileId: rec.tab.profile?.profileId ?? null }),
    url: openableUrl(rec.tab.url),
    title: rec.tab.title.slice(0, 1024),
    generation: rec.tab.generation,
    ...(rec.afterTabId && !live?.openerTabId ? { openerTabId: rec.afterTabId } : {}),
  });
  function closeFromHost(tabId: TabId) {
    const pending = closing.get(tabId);
    if (pending) return pending;
    if (!starting.delete(tabId) && !manager.getTabPresentation(tabId)) return;
    reported.delete(tabId);
    watched.get(tabId)?.();
    watched.delete(tabId);
    reopened.delete(tabId);
    const closed = manager.applyHostClosedTabs([tabId]).finally(() => closing.delete(tabId));
    closing.set(tabId, closed);
    // Where the tab stays listed, the Home's row speaks for it.
    store.releaseLocalTab(tabId);
    return closed;
  }
  function reapOutlived() {
    if (!current()) return;
    for (const tabId of [...watched.keys(), ...starting])
      if (outlived(client, tabId)) void closeFromHost(tabId)?.catch(() => undefined);
  }
  function schedule() {
    if (!current() || !connected || inFlight || !dirty || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sync();
    }, retryMs || 80);
  }
  const send = () => ((dirty = true), schedule());
  function batch() {
    const snapshot = client.getSnapshot();
    const listedOnHome = records.homeLayout ? new Set(tabLayoutIds(records.homeLayout)) : null;
    const allowedProfiles =
      !snapshot.tabCloseGenerationAvailable &&
      snapshot.loadedResources?.includes("browser-profile") === true
        ? new Set<string>(
            snapshot.browserProfiles
              .filter((p) => p.homeRunnerId === manager.runnerId)
              .map((p) => p.id),
          )
        : null;
    const runningById = new Map(
      manager
        .describeLocalTabs()
        .filter((p) => !outlived(client, p.tabId) && !closing.has(p.tabId))
        .map((p) => [p.tabId, p]),
    );
    for (const id of reported.keys()) if (!records.records.has(id)) reported.delete(id);
    for (const id of seenHome.keys()) if (!records.records.has(id)) seenHome.delete(id);
    const tabs: LocalTabDescriptor[] = [];
    const closedTabs: { tabId: TabId; generation: number }[] = [];
    for (const rec of records.records.values()) {
      const { tabId } = rec.tab;
      if (rec.closed) {
        if (
          reported.get(tabId)?.key !== `closed:${rec.tab.generation}` &&
          closedTabs.length < tabsMaxPerMutation
        )
          closedTabs.push({ tabId, generation: rec.tab.generation });
        continue;
      }
      if (starting.has(tabId) || closing.has(tabId)) continue;
      if (rec.at !== undefined && !listedOnHome?.has(tabId)) continue;
      if (allowedProfiles && rec.tab.profile && !allowedProfiles.has(rec.tab.profile.profileId))
        continue;
      const tab = recordDescriptor(rec, runningById.get(tabId));
      if (tabs.length < tabsMaxPerMutation && reported.get(tabId)?.key !== pageKey(tab))
        tabs.push(tab);
    }
    return { tabs, closedTabs, receipts: [...acknowledged].slice(0, tabsMaxPerMutation) };
  }
  async function sync() {
    if (!current() || !connected || inFlight) return;
    const controller = new AbortController();
    inFlight = controller;
    const { signal } = controller;
    try {
      while (current() && !signal.aborted) {
        dirty = false;
        const { tabs, closedTabs, receipts } = batch();
        if (!tabs.length && !closedTabs.length && !receipts.length) break;
        const result = await client.syncLocalTabs(
          {
            runnerId: RunnerIdSchema.parse(manager.runnerId),
            tabs,
            ...(client.getSnapshot().tabCloseGenerationAvailable
              ? { closedTabs }
              : { closedTabIds: closedTabs.map((t) => t.tabId) }),
            ...(receipts.length ? { ackedClosedTabIds: receipts } : {}),
          },
          { signal },
        );
        if (!current() || signal.aborted) return;
        retryMs = 0;
        for (const t of tabs) markReported(t);
        for (const { tabId, generation } of closedTabs)
          reported.set(tabId, { key: `closed:${generation}` });
        for (const id of receipts) acknowledged.delete(id);
        for (const id of result.closeTabIds) {
          if (!store.get(id) || outlived(client, id)) await closeFromHost(id);
          acknowledged.add(id);
          dirty = true;
        }
      }
    } catch {
      if (!current() || signal.aborted) return;
      dirty = true;
      retryMs = Math.min(30_000, retryMs ? retryMs * 2 : 1_000);
    } finally {
      if (inFlight === controller) {
        inFlight = undefined;
        schedule();
      }
    }
  }
  function reconcileHome() {
    if (!current()) return;
    for (const [tabId, rec] of records.records) {
      if (rec.closed) continue;
      const homeRow = records.homeRows?.get(tabId);
      if (!homeRow) continue;
      const prev = seenHome.get(tabId);
      if (prev?.row === homeRow) continue;
      const recTag = tag(rec.tab);
      const homeTag = tag(homeRow);
      seenHome.set(tabId, { row: homeRow, homeTag, recTag });
      if (prev && prev.recTag === recTag && prev.homeTag === homeTag) continue;
      const sent = reported.get(tabId);
      if (sent?.url !== undefined && (homeRow.url !== sent.url || homeRow.title !== sent.title)) {
        reported.delete(tabId);
        send();
      }
    }
  }
  function update(notify = true) {
    if (!current()) return;
    for (const tabId of manager.takeLocalClosures()) {
      const row = store.get(tabId) ?? records.records.get(tabId)?.tab;
      if (row) store.updateDeviceTabs((d) => d.close(tabId, row));
    }
    const descriptors = new Map(manager.describeLocalTabs().map((p) => [p.tabId, p]));
    const pages = manager.listLocalTabs(true);
    const owned = new Set(pages.filter((p) => !p.managed).map((p) => p.surfaceId as TabId));
    for (const [tabId, stop] of watched) {
      if (owned.has(tabId)) continue;
      stop();
      watched.delete(tabId);
    }
    for (const view of pages) {
      const tabId = view.surfaceId as TabId;
      if (view.managed) {
        const existing = store.get(tabId);
        if (!existing) continue;
        const row = records.homeRows?.get(tabId);
        if (row && !seenHome.has(tabId))
          seenHome.set(tabId, { row, homeTag: tag(row), recTag: tag(existing) });
        const url = viewUrl(view, existing.url);
        const title = view.title || existing.title;
        if (
          store.updateDeviceTabs((d) =>
            d.note(tabId, url, title, existing, existing.generation ?? 1, true),
          )
        ) {
          const rec = records.records.get(tabId);
          if (rec && !rec.closed) markReported(recordDescriptor(rec));
        }
        continue;
      }
      if (outlived(client, tabId)) {
        void closeFromHost(tabId)?.catch(() => undefined);
        continue;
      }
      publishLocalTab(client, manager, tabId, descriptors.get(tabId)?.openerTabId ?? undefined);
      if (!watched.has(tabId)) {
        const stopNative = manager.subscribeTab(tabId, () => {
          if (current() && store.get(tabId)) publishLocalTab(client, manager, tabId);
        });
        const stopHost = store.subscribeTab(tabId, () => {
          if (
            current() &&
            (outlived(client, tabId) ||
              (connected && store.complete && !store.syncing && !store.get(tabId)))
          )
            void closeFromHost(tabId)?.catch(() => undefined);
        });
        watched.set(tabId, () => (stopNative(), stopHost()));
      }
    }
    if (notify) send();
  }
  function connection() {
    const next = client.getSnapshot().connection === "connected";
    clearTimeout(timer);
    timer = undefined;
    retryMs = 0;
    if (next !== connected) {
      connected = next;
      inFlight?.abort();
      inFlight = undefined;
      reported.clear();
      seenHome.clear();
      if (connected) {
        reapOutlived();
        update();
      }
    } else if (connected) send();
  }
  const watch = createHostSelection(hostSnapshotStore(client), selectSyncWatch);
  const stops = [
    manager.onLocalSyncNeeded(update),
    manager.onLocalProfilesChanged?.(() => {
      if (current()) for (const listener of listeners) listener();
    }),
    manager.onLocalPageEnded((tabId) => {
      const tab = store.get(tabId);
      if (!current() || !tab || !store.strip.pinned.includes(tabId)) return false;
      store.updateDeviceTabs((d) =>
        d.note(tabId, openableUrl(tab.url), tab.title, tab, pageGeneration(client, tabId)),
      );
      store.releaseLocalTab(tabId);
      watched.get(tabId)?.();
      watched.delete(tabId);
      reopened.delete(tabId);
      leftToHome.add(tabId);
      send();
      return true;
    }),
    records.subscribe((home) => (reconcileHome(), !home && send())),
    store.subscribe(() => {
      if (manager.listLocalTabs(true).some((v) => v.managed)) update(false);
    }),
    store.subscribeStructure(() => (reapOutlived(), send())),
    records.onCloseSettled((tabId) => {
      const receipt = closeReceipts.get(tabId);
      closeReceipts.delete(tabId);
      receipt?.();
    }),
    watch.subscribe(connection),
  ];
  connected = client.getSnapshot().connection === "connected";
  update();
  return () => {
    if (current()) {
      bindings.delete(client);
      for (const listener of listeners) listener();
    }
    inFlight?.abort();
    inFlight = undefined;
    clearTimeout(timer);
    timer = undefined;
    dirty = false;
    for (const map of [reported, seenHome, acknowledged, starting, closeReceipts]) map.clear();
    for (const stop of stops) stop?.();
    for (const stop of watched.values()) stop();
    watched.clear();
  };
}
