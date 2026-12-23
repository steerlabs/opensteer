import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  createHostSelection,
  hostSnapshotStore,
  machineSelfRunnerId,
  openableUrl,
  workspaceBrowsers,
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

/*
 * This phone's own browser and its list of tabs. `DeviceTabs` holds the tabs and decides which
 * exist. Here a page and its tab are tied together: a tab opens its page, a page tells where its
 * tab is, one ends with the other, and `bindLocalTabs` tells the Home.
 */

type Binding = {
  readonly deploymentId: string;
  readonly manager: PhoneBrowserManager;
  /**
   * Tabs whose page could not open here, or closed itself, since the connection last changed. A
   * Home opens those. With none, the phone tries again once the person asks: `askAgain`.
   */
  readonly leftToHome: Set<TabId>;
  /** Who waits for the Home to hear that a tab closed. */
  readonly closeHeard: Map<TabId, () => void>;
};
const bindings = new WeakMap<HostClient, Binding>();
/** The generation of its tab that each agent's page was first seen with, as long as it runs. */
const agentPages = new WeakMap<PhoneBrowserManager, Map<TabId, number>>();

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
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

const connected = (client: HostClient) => client.getSnapshot().connection === "connected";

function pageRow(
  client: HostClient,
  manager: PhoneBrowserManager,
  tabId: TabId,
  profileId: string | null,
  url: string,
): Tab {
  const { browserProfiles, machines, tabs } = client.getSnapshot();
  const profile = browserProfiles.find(({ id }) => id === profileId);
  const machine = machines.find((device) => machineSelfRunnerId(device) === manager.runnerId);
  const now = new Date().toISOString();
  return {
    tabId,
    kind: "page",
    // With no Home yet, this phone's Runner stands for its device.
    computer: {
      computerId: tabs.deviceTabs?.deviceId ?? DeviceIdSchema.parse(manager.runnerId),
      name: machine?.name ?? "This phone",
    },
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

/** Where a page's tab is: where the page is going, until it is somewhere. */
const whereabouts = (page: ReturnType<PhoneBrowserManager["listLocalTabs"]>[number], tab: Tab) => ({
  url:
    page.pendingUrl ??
    page.navigationError?.failedUrl ??
    (page.loading && page.url === "about:blank" ? tab.url : page.url),
  title: page.title,
});

/**
 * Shows where the page of a tab here is and what it does, at once and without the Home. False when
 * the page is of a tab that is gone.
 */
export function publishLocalTab(
  client: HostClient,
  manager: PhoneBrowserManager,
  tabId: TabId,
  afterTabId?: TabId,
): boolean {
  const page = manager.getTabPresentation(tabId);
  if (!page) return false;
  const { tabs } = client.getSnapshot();
  const tab = tabs.get(tabId) ?? pageRow(client, manager, tabId, page.profileId ?? null, page.url);
  const generation = manager.tabGeneration(tabId) ?? 1;
  const current = tabs.updateDeviceTabs((own) =>
    own.note(tab, { ...whereabouts(page, tab), generation, afterTabId }),
  );
  if (!current) return false;
  client.patchLocalTab(tabId, {
    state: "open",
    loading: page.loading,
    pendingUrl: page.pendingUrl,
    navigationError: page.navigationError,
    security: page.security,
    history: page.history ?? undefined,
    residency: page.residency,
  });
  return true;
}

/** Device-owned pages work without an agent channel even on a connected phone. */
export function deviceOwnsTab(client: HostClient, tabId: TabId): boolean {
  return bindings.get(client)?.manager.tabGeneration(tabId) !== undefined;
}

/** Whether a tab's page of this phone's own is on its way. */
export const localTabStarting = (client: HostClient, tabId: TabId) =>
  deviceOwnsTab(client, tabId) && !bindings.get(client)?.manager.getTabPresentation(tabId);

/** Whether this phone keeps a listed tab's page and nothing of it runs, as after a relaunch. */
function keepsPageAtRest(client: HostClient, tab: Tab): boolean {
  const { tabs } = client.getSnapshot();
  const binding = bindings.get(client);
  if (!binding || tab.kind !== "page" || !tabs.deviceTabs?.owns(tab)) return false;
  const { manager } = binding;
  return (
    (tab.profile ? manager.readyLocalProfileIds().has(tab.profile.profileId) : opened(tab)) &&
    // A closed tab's row can stay on screen for a moment.
    tabs.strip.ordered.includes(tab.tabId) &&
    manager.tabGeneration(tab.tabId) === undefined &&
    !manager.getTabPresentation(tab.tabId)
  );
}

/** A Guest page an agent opened is that agent's own, and never joins the person's. */
const opened = (tab: Tab): boolean => tab.openedBy === "person" && tab.usedBy.length === 0;

/** Opens a tab's page here. The tab shows at once. Rejects if a tab still open gets no page. */
async function start(
  client: HostClient,
  binding: Binding,
  tab: Tab,
  input: Omit<OpenLocalTabInput, "tabId" | "url">,
): Promise<void> {
  const { manager } = binding;
  const { tabs } = client.getSnapshot();
  const { tabId, url = "about:blank", title, generation = 1 } = tab;
  const opening = manager.openLocalTab({ ...input, tabId, url });
  tabs.updateDeviceTabs((own) =>
    own.note(tab, { url, title, generation, afterTabId: input.openerTabId }),
  );
  client.patchLocalTab(tabId, {
    state: "open",
    loading: true,
    pendingUrl: url,
    navigationError: null,
    residency: "starting",
    security: deriveBrowserSecurityState(url),
  });
  try {
    await opening;
  } catch (error) {
    const record = tabs.deviceTabs?.records.get(tabId);
    if (record?.closed === false && record.tab.generation === generation) throw error;
  }
  if (bindings.get(client) === binding) publishLocalTab(client, manager, tabId);
}

/** Opens the page of a tab this phone keeps from its row alone: no Home, and no connection. */
export function reopenOnPhone(client: HostClient, tab: Tab): void {
  const binding = bindings.get(client);
  const { user, tabs } = client.getSnapshot();
  if (!binding || !user || !keepsPageAtRest(client, tab)) return;
  const { tabId, profile, generation = 1 } = tab;
  if (connected(client) && binding.leftToHome.has(tabId)) return;
  const identity = profile
    ? { kind: "profile" as const, profileId: profile.profileId }
    : { kind: "guest" as const, ownerId: user.id };
  void start(client, binding, tab, { identity, generation }).catch(() => {
    binding.leftToHome.add(tabId);
    // The Home's row speaks for the tab again.
    tabs.releaseLocalTab(tabId);
    notify();
  });
}

/** With no Home nobody else can open the page, so asking for the tab again tries it here again. */
export function askAgain(client: HostClient, tabId: TabId): void {
  if (!connected(client) && bindings.get(client)?.leftToHome.delete(tabId)) notify();
}

/** Whether a listed tab's page opens on this phone, with a Home or without one. */
export function useOpensHere(client: HostClient, tab: Tab | undefined): boolean {
  const read = () =>
    tab !== undefined &&
    !bindings.get(client)?.leftToHome.has(tab.tabId) &&
    keepsPageAtRest(client, tab);
  return useSyncExternalStore(subscribe, read, read);
}

/** Keeps a shown tab of this phone on this phone. Answers while its page is about to open here. */
export function useOwnPage(client: HostClient, tab: Tab, shown: boolean): boolean {
  const own = useOpensHere(client, tab) && shown;
  const { tabId } = tab;
  useLayoutEffect(() => {
    if (shown) askAgain(client, tabId);
  }, [client, shown, tabId]);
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
  const { manager } = binding;
  const { deploymentId, session, tabs, user } = client.getSnapshot();
  if (deploymentId !== binding.deploymentId || session !== "authenticated") return null;
  return workspaceBrowsers(client)
    .forTarget(target)
    .openLocal(
      target,
      {
        platform: "phone",
        runnerId: manager.runnerId,
        localProfileIds: manager.readyLocalProfileIds?.() ?? emptyProfileIds,
        computerId: tabs.deviceTabs?.deviceId ?? DeviceIdSchema.parse(manager.runnerId),
      },
      () => {
        const profileId = "profileId" in target ? target.profileId : null;
        if (!profileId && !user) return null;
        const tab = pageRow(client, manager, createLocalTabId(), profileId, target.url);
        const page = start(client, binding, tab, {
          identity: profileId
            ? { kind: "profile", profileId }
            : { kind: "guest", ownerId: user!.id },
          ...options,
          ...(target.viewport ? { viewport: target.viewport } : {}),
        });
        return {
          tabId: tab.tabId,
          opened: page.catch((error: unknown) => {
            tabs.updateDeviceTabs((own) => own.close(tab));
            throw error;
          }),
        };
      },
    );
}

/** Closes a tab this phone keeps, and its page if one runs. Null leaves it to a command. */
export function closeOnPhone(client: HostClient, tabId: TabId): Promise<void> | null {
  const binding = bindings.get(client);
  if (!binding) return null;
  const { manager, deploymentId } = binding;
  const { tabs } = client.getSnapshot();
  const tab = tabs.get(tabId);
  if (
    !deviceOwnsTab(client, tabId) &&
    !manager.localPresentation(deploymentId, tabId) &&
    !(tab && keepsPageAtRest(client, tab))
  )
    return null;
  const closed = manager.closeLocalTab(tabId);
  if (tab) tabs.updateDeviceTabs((own) => own.close(tab));
  return closed;
}

/** The Host can reopen a saved tab only once it has recorded that tab's close. */
export function onLocalCloseSynced(client: HostClient, tabId: TabId, listener: () => void) {
  const heard = bindings.get(client)?.closeHeard;
  heard?.set(tabId, listener);
  return () => {
    if (heard?.get(tabId) === listener) heard.delete(tabId);
  };
}

/** What a tab at rest is told by. What its page does goes with it while one runs. */
const place = (tab: Pick<Tab, "url" | "title"> | undefined) => tab && `${tab.url}\0${tab.title}`;
const said = ({ progress: _progress, ...tab }: LocalTabDescriptor) => JSON.stringify(tab);

const selectConnection = (snapshot: HostSnapshot) => snapshot.connection === "connected";
/** Only a Home from before `tab-close-generation-v1` needs its profiles watched: `endWithProfile`. */
const selectProfiles = (snapshot: HostSnapshot) => {
  if (snapshot.tabCloseGenerationAvailable) return null;
  // Reading them is what asks the Home for them, so they are read before there is an answer.
  const { browserProfiles, loadedResources } = snapshot;
  return loadedResources?.includes("browser-profile") ? browserProfiles : null;
};
/** Reading the tabs, and which device this is, keeps both coming whatever screen is up. */
const selectTabs = ({ machines, tabs }: HostSnapshot) => machines && tabs;

/** Ties the pages here to their tabs, and tells the Home of both. One sender per phone. */
export function bindLocalTabs(
  client: HostClient,
  deploymentId: string,
  manager: PhoneBrowserManager,
): () => void {
  const binding: Binding = {
    deploymentId,
    manager,
    leftToHome: new Set(),
    closeHeard: new Map(),
  };
  bindings.set(client, binding);
  notify();
  const { leftToHome, closeHeard } = binding;
  const store = client.getSnapshot().tabs;
  const own = store.useDeviceTabs({ runnerId: manager.runnerId });
  const current = () => bindings.get(client) === binding;
  const pages = new Map<TabId, () => void>();
  const agents = agentPages.get(manager) ?? new Map<TabId, number>();
  agentPages.set(manager, agents);
  const closing = new Map<TabId, Promise<void>>();

  /** Ends the page of a tab that is gone, or was closed and opened again elsewhere since. */
  function endPage(tabId: TabId) {
    const generation = manager.tabGeneration(tabId);
    if (generation === undefined) return;
    const record = own.records.get(tabId);
    if (record && !record.closed && record.tab.generation <= generation) return;
    const ended = manager
      .applyHostClosedTabs([tabId])
      .catch(() => undefined)
      .finally(() => closing.delete(tabId));
    closing.set(tabId, ended);
    store.releaseLocalTab(tabId);
  }
  /** Takes in what the pages here did. */
  function update() {
    if (!current()) return;
    for (const tabId of manager.takeLocalClosures()) {
      const record = own.records.get(tabId);
      if (record) store.updateDeviceTabs(() => own.close(record.tab));
    }
    const running = manager.listLocalTabs(true);
    const openers = new Map(manager.describeLocalTabs().map((tab) => [tab.tabId, tab.openerTabId]));
    for (const [tabId, stop] of pages)
      if (!running.some((page) => page.surfaceId === tabId)) {
        stop();
        pages.delete(tabId);
      }
    for (const tabId of agents.keys())
      if (!running.some((page) => page.surfaceId === tabId && page.managed)) agents.delete(tabId);
    for (const page of running) {
      const tabId = page.surfaceId as TabId;
      // An agent's page: the Home runs it, and lists its tab or has ended it. Only where it went
      // is noted here.
      if (page.managed) {
        const record = own.records.get(tabId);
        if (record && !agents.has(tabId)) agents.set(tabId, record.tab.generation);
        if (record?.closed === false) {
          const { tab } = record;
          const met = agents.get(tabId)!;
          // Opened again elsewhere since: only the Home knows whether this page is still the old one.
          const now: Pick<Tab, "url" | "title" | "generation"> =
            met < tab.generation
              ? (own.home.rows.get(tabId) ?? tab)
              : { ...whereabouts(page, tab), generation: met };
          const { url, title, generation = 1 } = now;
          store.updateDeviceTabs(() => own.note(tab, { url, title, generation }));
        }
        continue;
      }
      if (!pages.has(tabId))
        pages.set(
          tabId,
          manager.subscribeTab(tabId, () => {
            if (current() && store.get(tabId)) publishLocalTab(client, manager, tabId);
          }),
        );
      if (!publishLocalTab(client, manager, tabId, openers.get(tabId) ?? undefined)) endPage(tabId);
    }
    send();
  }
  /** A tab goes with its profile. An older Home refuses all it is told if one tab's is deleted. */
  function endWithProfile() {
    const profiles = selectProfiles(client.getSnapshot());
    if (!profiles) return;
    const kept = new Set<string>(
      profiles.flatMap(({ id, homeRunnerId }) =>
        homeRunnerId === null || homeRunnerId === manager.runnerId ? [id] : [],
      ),
    );
    for (const { closed, tab } of own.records.values())
      if (!closed && tab.profile && !kept.has(tab.profile.profileId)) {
        store.updateDeviceTabs(() => own.close(tab));
        endPage(tab.tabId);
      }
  }

  /** What was said of each tab on this connection, and what the Home had of it after. */
  const told = new Map<TabId, { readonly said: string; readonly heard: string | undefined }>();
  /** Tabs the Home had ended, whose pages here are gone too. It waits to hear so of a Guest's. */
  const ended = new Set<TabId>();
  let online = false;
  let dirty = false;
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 0;

  /**
   * What the Home does not have yet: each close, each running page once per connection, and any
   * tab the Home has otherwise than this phone. A Home may keep an address or title a little
   * differently; what it answered with is then left at that.
   */
  function news() {
    const running = new Map(manager.describeLocalTabs().map((page) => [page.tabId, page]));
    const managed = new Set(
      manager.listLocalTabs(true).flatMap((page) => (page.managed ? [page.surfaceId] : [])),
    );
    const tabs: LocalTabDescriptor[] = [];
    const closedTabs: { readonly tabId: TabId; readonly generation: number }[] = [];
    for (const record of own.records.values()) {
      if (record.closed) closedTabs.push(record.tab);
      if (record.closed || localTabStarting(client, record.tab.tabId)) continue;
      const { tab, at, afterTabId } = record;
      const { tabId, url, title, generation, profile } = tab;
      const before = told.get(tabId);
      // The Home runs an agent's page itself, and hears of it there unless told otherwise since.
      if (managed.has(tabId) && !before) continue;
      const page = running.get(tabId);
      const row = own.home.rows.get(tabId);
      // The Home had it once, and its row is still to come.
      if (!page && !row && at !== undefined && !own.home.complete) continue;
      const agrees = place(row) === place(tab);
      if (!before && !page && agrees) continue;
      const now: LocalTabDescriptor = {
        ...(page?.generation === generation
          ? page
          : { tabId, profileId: profile?.profileId ?? null }),
        ...(afterTabId ? { openerTabId: afterTabId } : {}),
        url: openableUrl(url),
        title,
        generation,
      };
      if (before?.said === said(now) && (agrees || before.heard === place(row))) continue;
      tabs.push(now);
    }
    return {
      tabs: tabs.slice(0, tabsMaxPerMutation),
      closedTabs: closedTabs.slice(0, tabsMaxPerMutation),
      ackedClosedTabIds: [...ended].slice(0, tabsMaxPerMutation),
    };
  }
  function send() {
    dirty = true;
    if (!current() || !online || request || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void sync();
    }, retryMs || 80);
  }
  async function sync() {
    if (!current() || !online || request) return;
    const { signal } = (request = new AbortController());
    const dropped = () => !current() || signal.aborted;
    try {
      while (!dropped()) {
        dirty = false;
        endWithProfile();
        const { tabs, closedTabs, ackedClosedTabIds } = news();
        if (!tabs.length && !closedTabs.length && !ackedClosedTabIds.length) break;
        const answer = await client.syncLocalTabs(
          {
            runnerId: RunnerIdSchema.parse(manager.runnerId),
            tabs,
            ...(client.getSnapshot().tabCloseGenerationAvailable
              ? { closedTabs }
              : { closedTabIds: closedTabs.map(({ tabId }) => tabId) }),
            ...(ackedClosedTabIds.length ? { ackedClosedTabIds } : {}),
          },
          { signal },
        );
        if (dropped()) return;
        retryMs = 0;
        for (const tabId of ackedClosedTabIds) ended.delete(tabId);
        for (const tab of tabs)
          told.set(tab.tabId, { said: said(tab), heard: place(own.home.rows.get(tab.tabId)) });
        store.updateDeviceTabs(() => own.answered({ tabs, closedTabs }, answer));
        for (const tabId of answer.closeTabIds) {
          await closing.get(tabId);
          ended.add(tabId);
        }
      }
      retryMs = 0;
    } catch {
      if (dropped()) return;
      dirty = true;
      retryMs = Math.min(30_000, retryMs ? retryMs * 2 : 1_000);
    } finally {
      if (request?.signal === signal) {
        request = undefined;
        if (dirty) send();
      }
    }
  }
  function connection() {
    online = connected(client);
    request?.abort();
    request = undefined;
    clearTimeout(timer);
    timer = undefined;
    retryMs = 0;
    told.clear();
    leftToHome.clear();
    notify();
    update();
  }

  const snapshots = hostSnapshotStore(client);
  const stops = [
    manager.onLocalSyncNeeded(update),
    manager.onLocalProfilesChanged?.(notify),
    // A pin outlives the page that closed itself, and the page does not open again by itself.
    manager.onLocalPageEnded((tabId) => {
      if (!current() || !store.strip.pinned.includes(tabId)) return false;
      leftToHome.add(tabId);
      store.releaseLocalTab(tabId);
      send();
      return true;
    }),
    own.subscribe((gone) => {
      if (!current()) return;
      for (const tabId of gone) {
        const heard = closeHeard.get(tabId);
        closeHeard.delete(tabId);
        heard?.();
        endPage(tabId);
      }
      update();
    }),
    createHostSelection(snapshots, selectConnection).subscribe(connection),
    createHostSelection(snapshots, selectProfiles).subscribe(send),
    createHostSelection(snapshots, selectTabs).subscribe(update),
  ];
  connection();
  return () => {
    if (current()) {
      bindings.delete(client);
      notify();
    }
    request?.abort();
    clearTimeout(timer);
    for (const stop of [...stops, ...pages.values()]) stop?.();
  };
}
