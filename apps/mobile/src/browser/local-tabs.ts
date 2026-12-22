import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  workspaceBrowsers,
  machineSelfRunnerId,
  openableUrl,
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

function pageKey({ progress: _progress, ...page }: LocalTabDescriptor) {
  return JSON.stringify(page);
}

function computer(client: HostClient, manager: PhoneBrowserManager): Tab["computer"] {
  const machine = client
    .getSnapshot()
    .machines.find((device) => machineSelfRunnerId(device) === manager.runnerId);
  return {
    computerId: DeviceIdSchema.parse(
      machine?.id ?? client.getSnapshot().tabs.deviceId ?? manager.runnerId,
    ),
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
        : {
            profileId: BrowserProfileIdSchema.parse(profileId),
            name: profile?.name ?? "Profile",
          },
    createdAt: now,
    updatedAt: now,
  };
}

/** Publish the native tab before following a popup, even before the manager's sync microtask. */
export function publishLocalTab(
  client: HostClient,
  manager: PhoneBrowserManager,
  tabId: TabId,
  afterTabId?: TabId,
): void {
  const tab = manager.getTabPresentation(tabId);
  if (!tab) return;
  const { tabs } = client.getSnapshot();
  const existing = tabs.get(tabId);
  const url =
    tab.pendingUrl ??
    tab.navigationError?.failedUrl ??
    (tab.loading && tab.url === "about:blank" ? existing?.url : undefined) ??
    tab.url;
  const patch = {
    state: "open" as const,
    url,
    title: tab.title,
    loading: tab.loading,
    pendingUrl: tab.pendingUrl,
    navigationError: tab.navigationError,
    security: tab.security,
    history: tab.history ?? undefined,
    residency: tab.residency,
    ...(existing && existing.url !== url ? { preview: null } : {}),
  };
  if (existing) {
    // Mount, dialog, progress, and geometry notifications don't change the tab list.
    const changed = (Object.keys(patch) as (keyof typeof patch)[]).some(
      (key) => existing[key] !== patch[key],
    );
    if (changed) {
      tabs.moveHere(tabId, url, tab.title, pageGeneration(client, tabId));
      client.patchLocalTab(tabId, patch);
    }
  } else
    tabs.openHere(
      { ...pageRow(client, manager, tabId, tab.profileId ?? null, url), ...patch },
      afterTabId,
    );
}

function pageGeneration(client: HostClient, tabId: TabId): number {
  return bindings.get(client)?.reopened.get(tabId) ?? 1;
}

/** The page here is of a tab that is gone: closed here, or closed and opened again elsewhere. */
function outlived(client: HostClient, tabId: TabId): boolean {
  const { tabs } = client.getSnapshot();
  const generation = pageGeneration(client, tabId);
  const now = tabs.get(tabId)?.generation;
  return tabs.outbox.get(tabId)?.kind === "closed" || (now !== undefined && now > generation);
}

/** Device-owned pages work without an agent channel even on a connected phone. */
export function deviceOwnsTab(client: HostClient, tabId: TabId): boolean {
  const binding = bindings.get(client);
  return !!binding && (binding.starting.has(tabId) || binding.watched.has(tabId));
}

export function localTabStarting(client: HostClient, tabId: TabId): boolean {
  return bindings.get(client)?.starting.has(tabId) === true;
}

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
    client.getSnapshot().tabs.get(tab.tabId) !== undefined &&
    !starting.has(tab.tabId) &&
    !manager.getTabPresentation(tab.tabId)
  );
}

function opensOwnPage(client: HostClient, tab: Tab): boolean {
  return !bindings.get(client)?.leftToHome.has(tab.tabId) && keepsPageAtRest(client, tab);
}

/** A Guest page an agent opened is that agent's own, and never joins the person's. */
const opened = (tab: Tab): boolean => tab.openedBy === "person" && tab.usedBy.length === 0;

/** Opens the page of a tab this phone keeps from its row alone: no Home, and no connection. */
function reopenOnPhone(client: HostClient, tab: Tab): void {
  const binding = bindings.get(client);
  const { user } = client.getSnapshot();
  if (!binding || !user || !opensOwnPage(client, tab)) return;
  const { leftToHome, manager, reopened, starting } = binding;
  const { tabId } = tab;
  const url = tab.url ?? "about:blank";
  const settle = () => starting.delete(tabId) && bindings.get(client) === binding;
  starting.add(tabId);
  reopened.set(tabId, tab.generation ?? 1);
  void manager
    .openLocalTab({
      tabId,
      url,
      identity: tab.profile
        ? { kind: "profile", profileId: tab.profile.profileId }
        : { kind: "guest", ownerId: user.id },
    })
    .then(
      () => {
        if (settle()) publishLocalTab(client, manager, tabId);
      },
      () => {
        if (!settle()) return;
        reopened.delete(tabId);
        leftToHome.add(tabId);
        client.getSnapshot().tabs.releaseLocalTab(tabId);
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
  options: {
    readonly openerTabId?: TabId;
  } = {},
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
        let identity: OpenLocalTabInput["identity"];
        if ("profileId" in target) {
          identity = { kind: "profile", profileId: target.profileId };
        } else {
          if (!snapshot.user) return null;
          identity = { kind: "guest", ownerId: snapshot.user.id };
        }
        const tabId = createLocalTabId();
        starting.add(tabId);
        const opened = manager.openLocalTab({
          tabId,
          identity,
          url: target.url,
          ...options,
          ...(target.viewport ? { viewport: target.viewport } : {}),
        });
        client.getSnapshot().tabs.openHere(
          {
            ...pageRow(
              client,
              manager,
              tabId,
              "profileId" in target ? target.profileId : null,
              target.url,
            ),
            pendingUrl: target.url,
            loading: true,
            residency: "starting",
            security: deriveBrowserSecurityState(target.url),
          },
          options.openerTabId,
        );
        return {
          tabId,
          opened: opened.then(
            () => {
              starting.delete(tabId);
              if (bindings.get(client) === binding) publishLocalTab(client, manager, tabId);
            },
            (error: unknown) => {
              if (starting.delete(tabId) && bindings.get(client) === binding) {
                client.getSnapshot().tabs.discardUnregisteredTab(tabId);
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
  if (never) tabs.discardUnregisteredTab(tabId);
  else tabs.closeHere(tabId);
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
  const binding = {
    deploymentId,
    manager,
    starting,
    leftToHome,
    reopened,
    watched,
    closeReceipts,
  };
  bindings.set(client, binding);
  for (const listener of listeners) listener();
  const current = () => bindings.get(client) === binding;
  const store = client.getSnapshot().tabs;
  let connected = false;
  let dirty = false;
  let sending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 0;
  const reported = new Map<TabId, string>();
  let connectionGeneration = 0;
  const acknowledged = new Set<TabId>();
  const closing = new Map<TabId, Promise<void>>();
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
  function schedule() {
    if (!current() || !connected || sending || !dirty || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sync();
    }, retryMs || 80);
  }
  function batch() {
    const tabs: LocalTabDescriptor[] = [];
    const closedTabs: { tabId: TabId; generation: number }[] = [];
    const running = new Set<TabId>();
    for (const page of manager.describeLocalTabs()) {
      const { tabId } = page;
      running.add(tabId);
      if (outlived(client, tabId) || closing.has(tabId)) continue;
      const entry = store.outbox.get(tabId);
      const tab = { ...page, generation: pageGeneration(client, tabId) };
      if (entry) {
        tab.url = openableUrl(entry.tab.url);
        tab.title = entry.tab.title.slice(0, 1024);
      }
      if (
        tabs.length < tabsMaxPerMutation &&
        ((entry && entry.acceptedAt === undefined) || reported.get(tabId) !== pageKey(tab))
      )
        tabs.push(tab);
    }
    for (const id of reported.keys()) if (!running.has(id)) reported.delete(id);
    for (const [tabId, { kind, tab, afterTabId, acceptedAt }] of store.outbox) {
      if (acceptedAt !== undefined) continue;
      if (kind === "closed") {
        if (closedTabs.length < tabsMaxPerMutation)
          closedTabs.push({ tabId, generation: tab.generation });
      } else if (tabs.length < tabsMaxPerMutation && !running.has(tabId) && !starting.has(tabId)) {
        tabs.push({
          tabId,
          profileId: tab.profile?.profileId ?? null,
          url: openableUrl(tab.url),
          title: tab.title.slice(0, 1024),
          generation: tab.generation,
          ...(afterTabId ? { openerTabId: afterTabId } : {}),
        });
      }
    }
    return { tabs, closedTabs, receipts: [...acknowledged].slice(0, tabsMaxPerMutation) };
  }

  async function sync() {
    if (!current() || !connected) return;
    sending = true;
    const generation = connectionGeneration;
    try {
      while (current() && generation === connectionGeneration) {
        dirty = false;
        const { tabs, closedTabs, receipts } = batch();
        if (!tabs.length && !closedTabs.length && !receipts.length) break;
        const result = await client.syncLocalTabs({
          runnerId: RunnerIdSchema.parse(manager.runnerId),
          tabs,
          ...(client.getSnapshot().tabCloseGenerationAvailable
            ? { closedTabs }
            : { closedTabIds: closedTabs.map((tab) => tab.tabId) }),
          ...(receipts.length ? { ackedClosedTabIds: receipts } : {}),
        });
        if (!current() || generation !== connectionGeneration) return;
        retryMs = 0;
        for (const tab of tabs) reported.set(tab.tabId, pageKey(tab));
        for (const { tabId } of closedTabs) {
          const entry = store.outbox.get(tabId);
          if ((entry && entry.acceptedAt === undefined) || store.get(tabId)) continue;
          const receipt = closeReceipts.get(tabId);
          closeReceipts.delete(tabId);
          receipt?.();
        }
        for (const id of receipts) acknowledged.delete(id);
        for (const id of result.closeTabIds) {
          if (!store.get(id)) await closeFromHost(id);
          acknowledged.add(id);
          dirty = true;
        }
        if (Math.max(tabs.length, closedTabs.length, receipts.length) < tabsMaxPerMutation) break;
      }
    } catch {
      if (!current() || generation !== connectionGeneration) return;
      dirty = true;
      retryMs = Math.min(30_000, retryMs ? retryMs * 2 : 1_000);
    } finally {
      sending = false;
      schedule();
    }
  }
  function send() {
    dirty = true;
    schedule();
  }
  function update() {
    if (!current()) return;
    for (const tabId of manager.takeLocalClosures()) store.closeHere(tabId);
    const pages = manager.describeLocalTabs();
    const live = new Set(pages.map(({ tabId }) => tabId));
    for (const [tabId, stop] of watched) {
      if (live.has(tabId)) continue;
      stop();
      watched.delete(tabId);
    }
    for (const { tabId, openerTabId } of pages) {
      if (outlived(client, tabId)) {
        void closeFromHost(tabId)?.catch(() => undefined);
        continue;
      }
      if (!watched.has(tabId)) {
        // Native chrome updates reach the grid immediately without scheduling any Host work;
        // high-frequency progress ticks stay in PhoneBrowserManager for LoadingProgressLine.
        const stopNative = manager.subscribeTab(tabId, () => {
          if (current() && store.get(tabId)) publishLocalTab(client, manager, tabId);
        });
        // A streamed close can arrive while the native page is idle, with no sync due.
        // A partial inventory on reconnect is not evidence that the Host closed a tab.
        const stopHost = store.subscribeTab(tabId, () => {
          if (!current() || !connected) return;
          const gone = store.complete && !store.syncing && !store.get(tabId);
          if (gone || outlived(client, tabId)) void closeFromHost(tabId)?.catch(() => undefined);
        });
        watched.set(tabId, () => {
          stopNative();
          stopHost();
        });
      }
      publishLocalTab(client, manager, tabId, openerTabId ?? undefined);
    }
    send();
  }
  function connection() {
    const next = client.getSnapshot().connection === "connected";
    if (next === connected) return;
    connected = next;
    connectionGeneration++;
    clearTimeout(timer);
    timer = undefined;
    retryMs = 0;
    reported.clear();
    if (connected) update();
  }
  const unsubscribe = manager.onLocalSyncNeeded(update);
  const stopProfiles = manager.onLocalProfilesChanged?.(() => {
    if (!current()) return;
    for (const listener of listeners) listener();
  });
  const stopEnded = manager.onLocalPageEnded((tabId) => {
    const tab = store.get(tabId);
    if (!current() || !tab || !store.strip.pinned.includes(tabId)) return false;
    store.moveHere(tabId, openableUrl(tab.url), tab.title, pageGeneration(client, tabId), true);
    store.releaseLocalTab(tabId);
    watched.get(tabId)?.();
    watched.delete(tabId);
    leftToHome.add(tabId);
    return true;
  });
  const stopOutbox = store.subscribeOutbox(send);
  const detach = client.subscribe(connection);
  connected = client.getSnapshot().connection === "connected";
  update();
  return () => {
    if (current()) {
      bindings.delete(client);
      for (const listener of listeners) listener();
    }
    clearTimeout(timer);
    timer = undefined;
    dirty = false;
    reported.clear();
    acknowledged.clear();
    starting.clear();
    unsubscribe();
    stopProfiles?.();
    stopEnded();
    stopOutbox();
    for (const stop of watched.values()) stop();
    watched.clear();
    closeReceipts.clear();
    detach();
  };
}
