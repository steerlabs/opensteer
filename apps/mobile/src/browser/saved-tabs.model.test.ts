import {
  createTabsClient,
  DeviceTabs,
  SavedTabsSchema,
  TabStore,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import {
  createId,
  createLocalTabId,
  deriveBrowserSecurityState,
  DeviceIdSchema,
  RunnerIdSchema,
  tabGroupOf,
  tabLayoutIds,
  withTab,
  withTabAfter,
  withoutTabs,
  type BrowserProfileId,
  type ClosedPosition,
  type DeviceId,
  type RunnerId,
  type Tab,
  type TabGroup,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import {
  TabSyncLocalInputSchema,
  type LocalTabDescriptor,
  type TabCommand,
  type TabCommandResult,
  type TabLocalSyncResult,
  type TabSyncLocalInput,
} from "@opensteer/protocol/tabs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalPhoneTabPresentation, OpenLocalTabInput } from "../phone-browser/state.js";
import type { PhoneBrowserManager } from "../phone-browser/manager.js";
import { bindLocalTabs, closeOnPhone, openOnPhone, reopenOnPhone } from "./local-tabs.js";

afterEach(() => vi.useRealTimers());

/** Small deterministic PRNG (mulberry32), zero dependencies. */
function rng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (max: number) => Math.floor(next() * max),
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

function mergeResourceItems<T>(
  base: readonly T[],
  incoming: readonly T[],
  key: (item: T) => string,
): T[] {
  const byKey = new Map<string, T>();
  for (const item of base) byKey.set(key(item), item);
  for (const item of incoming) byKey.set(key(item), item);
  return [...byKey.values()];
}

interface HomeRow extends Tab {
  generation: number;
  closedAt: number | null;
  closedPosition: ClosedPosition | null;
}

interface LocalMeta {
  readonly pendingUrl: string | null;
  readonly progress: number | null;
  readonly residency: Tab["residency"];
  readonly generation: number;
}

/**
 * Small Home matching `packages/database/src/tab-store.ts:#syncLocal` and `tab-service.ts`:
 * generations, closed tabs, Guest tombstones, layout revision that moves ONLY on membership/order
 * changes (never on URL/title-only edits), and `tab-close-generation-v1` capability on or off.
 */
class ModelHome {
  readonly phoneDeviceId: DeviceId = DeviceIdSchema.parse(createId("device"));
  readonly macDeviceId: DeviceId = DeviceIdSchema.parse(createId("device"));
  readonly macProfileId: BrowserProfileId = createId("browserProfile");
  readonly phoneProfileId: BrowserProfileId;
  readonly secondProfileId: BrowserProfileId;
  readonly validProfiles = new Set<BrowserProfileId>();
  readonly rows = new Map<TabId, HomeRow>();
  readonly closedGuests = new Set<TabId>();
  readonly localTabMeta = new Map<TabId, LocalMeta>();
  layout: TabLayout = { revision: 1, items: [] };
  resourceRev = 1;
  #clock = 0;
  #groupSeq = 0;

  constructor(
    readonly tabCloseGenerationAvailable: boolean,
    phoneProfileId: BrowserProfileId,
    secondProfileId: BrowserProfileId,
  ) {
    this.phoneProfileId = phoneProfileId;
    this.secondProfileId = secondProfileId;
    this.validProfiles.add(phoneProfileId);
    this.validProfiles.add(secondProfileId);
  }

  #now(): string {
    return new Date(Date.UTC(2026, 11, 20) + ++this.#clock * 10).toISOString();
  }

  #bumpLayout(items: TabLayout["items"]): void {
    const next = JSON.stringify(items);
    if (next !== JSON.stringify(this.layout.items)) {
      this.layout = { revision: this.layout.revision + 1, items };
    }
    this.resourceRev++;
  }

  #rowView(row: HomeRow): Tab {
    const { closedAt: _closedAt, closedPosition: _pos, ...tab } = row;
    const groupId = tabGroupOf(this.layout, row.tabId);
    return { ...tab, groupId };
  }

  openTabs(): Tab[] {
    const out: Tab[] = [];
    for (const id of tabLayoutIds(this.layout)) {
      const row = this.rows.get(id);
      if (row && row.closedAt === null) out.push(this.#rowView(row));
    }
    return out;
  }

  openTabIds(): TabId[] {
    return tabLayoutIds(this.layout);
  }

  layoutCopy(): TabLayout {
    return structuredClone(this.layout);
  }

  openMacTab(url: string, title: string): Tab {
    const tabId = createLocalTabId();
    const at = this.#now();
    const row: HomeRow = {
      tabId,
      kind: "page",
      computer: { computerId: this.macDeviceId, name: "Mac" },
      state: "open",
      title,
      url,
      groupId: null,
      openedBy: "person",
      usedBy: [],
      profile: { profileId: this.macProfileId, name: "Mac Work" },
      generation: 1,
      createdAt: at,
      updatedAt: at,
      closedAt: null,
      closedPosition: null,
    };
    this.rows.set(tabId, row);
    this.#bumpLayout(withTab(this.layout.items, tabId));
    return this.#rowView(row);
  }

  closeTabs(tabIds: readonly TabId[]): { closed: TabId[]; layout: TabLayout } {
    const closed: TabId[] = [];
    let items = this.layout.items;
    for (const id of tabIds) {
      const row = this.rows.get(id);
      if (!row || row.closedAt !== null) continue;
      closed.push(id);
      this.localTabMeta.delete(id);
      items = withoutTabs(items, new Set([id])).filter(
        (item) => item.kind === "tab" || item.group.tabIds.length > 0,
      );
      if (row.profile === null) {
        this.closedGuests.add(id);
        this.rows.delete(id);
      } else {
        row.closedAt = ++this.#clock;
        row.generation += 1;
        row.updatedAt = this.#now();
      }
    }
    if (closed.length) this.#bumpLayout(items);
    return { closed, layout: this.layoutCopy() };
  }

  reopenTab(tabId: TabId, url: string, title: string): Tab | null {
    const row = this.rows.get(tabId);
    if (!row || row.closedAt === null || row.profile === null) return null;
    row.closedAt = null;
    row.generation += 1;
    row.url = url;
    row.title = title;
    row.updatedAt = this.#now();
    this.#bumpLayout(withTab(this.layout.items, tabId));
    return this.#rowView(row);
  }

  /** Close then reopen a saved tab on another device, bumping generation by +2. */
  closeAndReopen(tabId: TabId, url: string, title: string): Tab | null {
    const row = this.rows.get(tabId);
    if (!row || row.closedAt !== null || row.profile === null) return null;
    this.closeTabs([tabId]);
    return this.reopenTab(tabId, url, title);
  }

  regroup(tabId: TabId): boolean {
    const row = this.rows.get(tabId);
    if (!row || row.closedAt !== null) return false;
    const existingGroup = this.layout.items.find((item) => item.kind === "group");
    let items = withoutTabs(this.layout.items, new Set([tabId])).filter(
      (item) => item.kind === "tab" || item.group.tabIds.length > 0,
    );
    if (
      existingGroup &&
      existingGroup.kind === "group" &&
      tabGroupOf(this.layout, tabId) === null
    ) {
      items = items.map((item) =>
        item.kind === "group" && item.group.groupId === existingGroup.group.groupId
          ? {
              kind: "group" as const,
              group: { ...item.group, tabIds: [...item.group.tabIds, tabId] },
            }
          : item,
      );
      row.groupId = existingGroup.group.groupId;
    } else if (tabGroupOf(this.layout, tabId) !== null) {
      items = [...items, { kind: "tab" as const, tabId }];
      row.groupId = null;
    } else {
      const group: TabGroup = {
        groupId: createId("tabGroup"),
        name: `Group ${++this.#groupSeq}`,
        color: "blue",
        collapsed: false,
        tabIds: [tabId],
      };
      items = [...items, { kind: "group" as const, group }];
      row.groupId = group.groupId;
    }
    row.updatedAt = this.#now();
    this.#bumpLayout(items);
    return true;
  }

  togglePin(tabId: TabId): boolean {
    const row = this.rows.get(tabId);
    if (!row || row.closedAt !== null || row.profile === null) return false;
    const isPinned = this.layout.items.some(
      (item) => item.kind === "tab" && item.tabId === tabId && item.pinned === true,
    );
    const stripped = withoutTabs(this.layout.items, new Set([tabId])).filter(
      (item) => item.kind === "tab" || item.group.tabIds.length > 0,
    );
    const items: TabLayout["items"] = isPinned
      ? [...stripped, { kind: "tab", tabId }]
      : [{ kind: "tab", tabId, pinned: true }, ...stripped];
    row.groupId = null;
    row.updatedAt = this.#now();
    this.#bumpLayout(items);
    return true;
  }

  agentNavigate(tabId: TabId, url: string, title: string): boolean {
    const row = this.rows.get(tabId);
    if (!row || row.closedAt !== null || row.profile === null) return false;
    row.url = url;
    row.title = title;
    row.updatedAt = this.#now();
    this.resourceRev++;
    return true;
  }

  syncLocal(rawInput: TabSyncLocalInput): TabLocalSyncResult {
    const input = TabSyncLocalInputSchema.parse(rawInput);
    if (!this.tabCloseGenerationAvailable) {
      for (const tab of input.tabs) {
        if (tab.profileId !== null && !this.validProfiles.has(tab.profileId)) {
          throw new Error("404 profile unavailable on legacy Home");
        }
      }
    }

    const closes = new Map<TabId, number>();
    if (this.tabCloseGenerationAvailable && input.closedTabs?.length) {
      for (const { tabId, generation } of input.closedTabs) {
        closes.set(tabId, Math.max(closes.get(tabId) ?? 0, generation));
      }
    } else if (input.closedTabIds?.length) {
      for (const tabId of input.closedTabIds) {
        closes.set(tabId, Number.MAX_SAFE_INTEGER);
      }
    }

    let items = this.layout.items;
    let layoutChanged = false;
    let anyChange = false;
    if (closes.size) {
      for (const [id, maxGen] of closes) {
        const row = this.rows.get(id);
        if (
          !row ||
          row.closedAt !== null ||
          row.kind !== "page" ||
          row.computer.computerId !== this.phoneDeviceId ||
          row.generation > maxGen
        )
          continue;
        items = withoutTabs(items, new Set([id])).filter(
          (item) => item.kind === "tab" || item.group.tabIds.length > 0,
        );
        layoutChanged = true;
        anyChange = true;
        this.localTabMeta.delete(id);
        if (row.profile === null) {
          this.closedGuests.add(id);
          this.rows.delete(id);
        } else {
          row.closedAt = ++this.#clock;
          row.generation += 1;
          row.updatedAt = this.#now();
        }
      }
    }

    const closeTabIds: TabId[] = [];
    const syncedTabIds: TabId[] = [];
    const seen = new Set<TabId>();
    const layoutIds = new Set(tabLayoutIds({ items }));

    for (const entry of input.tabs) {
      if (closes.has(entry.tabId) || seen.has(entry.tabId)) continue;
      seen.add(entry.tabId);

      if (
        (entry.profileId !== null && !this.validProfiles.has(entry.profileId)) ||
        this.closedGuests.has(entry.tabId)
      ) {
        closeTabIds.push(entry.tabId);
        this.localTabMeta.delete(entry.tabId);
        continue;
      }

      const existing = this.rows.get(entry.tabId);
      if (existing) {
        if (existing.closedAt !== null) {
          closeTabIds.push(entry.tabId);
          this.localTabMeta.delete(entry.tabId);
          continue;
        }
        if (
          existing.kind !== "page" ||
          existing.computer.computerId !== this.phoneDeviceId ||
          (existing.profile?.profileId ?? null) !== entry.profileId
        ) {
          closeTabIds.push(entry.tabId);
          this.localTabMeta.delete(entry.tabId);
          continue;
        }
        if (entry.generation !== undefined && existing.generation > entry.generation) {
          // Newer generation on Home: return newer row, do NOT touch DB or localTabMeta.
          syncedTabIds.push(entry.tabId);
          continue;
        }
        const title = entry.title.slice(0, 1024);
        if (existing.title !== title || existing.url !== entry.url) {
          existing.title = title;
          existing.url = entry.url;
          existing.updatedAt = this.#now();
          anyChange = true;
        }
        this.localTabMeta.set(entry.tabId, {
          pendingUrl: entry.pendingUrl ?? null,
          progress: entry.progress ?? null,
          residency: entry.residency,
          generation: existing.generation,
        });
        syncedTabIds.push(entry.tabId);
        continue;
      }

      const at = this.#now();
      const row: HomeRow = {
        tabId: entry.tabId,
        kind: "page",
        computer: { computerId: this.phoneDeviceId, name: "Phone" },
        state: "open",
        title: entry.title.slice(0, 1024),
        url: entry.url,
        groupId: null,
        openedBy: "person",
        usedBy: [],
        profile:
          entry.profileId === null
            ? null
            : {
                profileId: entry.profileId,
                name: entry.profileId === this.phoneProfileId ? "Saved" : "Work",
              },
        generation: 1,
        createdAt: at,
        updatedAt: at,
        closedAt: null,
        closedPosition: null,
      };
      this.rows.set(entry.tabId, row);
      items =
        entry.openerTabId && layoutIds.has(entry.openerTabId)
          ? withTabAfter(items, entry.tabId, entry.openerTabId)
          : withTab(items, entry.tabId);
      layoutIds.add(entry.tabId);
      layoutChanged = true;
      anyChange = true;
      this.localTabMeta.set(entry.tabId, {
        pendingUrl: entry.pendingUrl ?? null,
        progress: entry.progress ?? null,
        residency: entry.residency,
        generation: 1,
      });
      syncedTabIds.push(entry.tabId);
    }

    if (layoutChanged) {
      this.#bumpLayout(items);
    } else if (anyChange) {
      this.resourceRev++;
    }

    const tabs = syncedTabIds.flatMap((id) => {
      const row = this.rows.get(id);
      return row && row.closedAt === null ? [this.#rowView(row)] : [];
    });
    return { tabs, layout: this.layoutCopy(), closeTabIds };
  }
}

interface FakeNativeTab {
  readonly tabId: TabId;
  readonly profileId: BrowserProfileId | null;
  readonly openerTabId: TabId | null;
  readonly deviceOwned: boolean;
  url: string;
  title: string;
  loading: boolean;
  pendingUrl: string | null;
  nativeGeneration: number;
  residency: "live" | "retained";
}

/** Fast, synchronous-friendly fake PhoneBrowserManager that records page lifecycle events. */
class FakePhoneBrowser {
  readonly runnerId: RunnerId;
  readonly tabs = new Map<TabId, FakeNativeTab>();
  readonly closedQueue = new Set<TabId>();
  readonly #readyProfiles: Set<BrowserProfileId>;
  readonly #tabListeners = new Map<TabId, Set<() => void>>();
  readonly #syncListeners = new Set<() => void>();
  readonly #endedListeners = new Set<(tabId: TabId) => boolean>();
  readonly #profileListeners = new Set<() => void>();
  readonly openCounts = new Map<TabId, number>();
  readonly unexpectedEvents: string[] = [];
  onHostClosed?: (tabId: TabId) => void;

  constructor(runnerId: RunnerId, readyProfiles: readonly BrowserProfileId[]) {
    this.runnerId = runnerId;
    this.#readyProfiles = new Set(readyProfiles);
  }

  readyLocalProfileIds(): ReadonlySet<string> {
    return this.#readyProfiles;
  }

  onLocalProfilesChanged(listener: () => void): () => void {
    this.#profileListeners.add(listener);
    return () => this.#profileListeners.delete(listener);
  }

  onLocalSyncNeeded(listener: () => void): () => void {
    this.#syncListeners.add(listener);
    return () => this.#syncListeners.delete(listener);
  }

  onLocalPageEnded(keeps: (tabId: TabId) => boolean): () => void {
    this.#endedListeners.add(keeps);
    return () => this.#endedListeners.delete(keeps);
  }

  subscribeTab(surfaceId: string, listener: () => void): () => void {
    const id = surfaceId as TabId;
    let set = this.#tabListeners.get(id);
    if (!set) this.#tabListeners.set(id, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) this.#tabListeners.delete(id);
    };
  }

  #notifyTab(tabId: TabId): void {
    for (const listener of this.#tabListeners.get(tabId) ?? []) listener();
  }

  #notifySync(): void {
    for (const listener of this.#syncListeners) listener();
  }

  #presentation(tab: FakeNativeTab): LocalPhoneTabPresentation {
    return {
      surfaceId: tab.tabId,
      nativeGeneration: tab.nativeGeneration,
      state: tab.residency === "live" ? "live-visible" : "retained",
      live: tab.residency === "live",
      mount: tab.residency === "live",
      title: tab.title,
      url: tab.url,
      loading: tab.loading,
      navigationFailed: false,
      pendingUrl: tab.pendingUrl,
      progress: null,
      navigationError: null,
      residency: tab.residency,
      security: deriveBrowserSecurityState(tab.url),
      history: null,
      isGuest: tab.profileId === null,
      profileId: tab.profileId,
      canGoBack: false,
      canGoForward: false,
      documentId: `doc-${tab.tabId}-${tab.nativeGeneration}`,
      geometryRevision: 1,
      dialog: null,
      dialogDefault: "",
      offlineStanding: "online",
      offlineStandingUntil: null,
    };
  }

  getTabPresentation(surfaceId: string): LocalPhoneTabPresentation | null {
    const tab = this.tabs.get(surfaceId as TabId);
    return tab ? this.#presentation(tab) : null;
  }

  localPresentation(_deploymentId: string, surfaceId: string) {
    const tab = this.tabs.get(surfaceId as TabId);
    return tab ? { sessionId: "local", surfaceId: tab.tabId } : null;
  }

  describeLocalTabs(): LocalTabDescriptor[] {
    return [...this.tabs.values()]
      .filter((tab) => tab.deviceOwned)
      .map((tab) => ({
        tabId: tab.tabId,
        profileId: tab.profileId,
        guestContextId: tab.profileId === null ? "guest-ctx" : null,
        openerTabId: tab.openerTabId,
        generation: tab.nativeGeneration,
        url: tab.url,
        title: tab.title.slice(0, 1024),
        pendingUrl: tab.pendingUrl,
        progress: null,
        navigationError: null,
        residency: tab.residency,
      }));
  }

  listLocalTabs(
    includeManaged = false,
  ): readonly (LocalPhoneTabPresentation & { readonly managed?: true })[] {
    return [...this.tabs.values()].flatMap((tab) => {
      if (!tab.deviceOwned && (!includeManaged || tab.profileId === null)) return [];
      const view = this.#presentation(tab);
      return [tab.deviceOwned ? view : { ...view, managed: true as const }];
    });
  }

  takeLocalClosures(): TabId[] {
    const closed = [...this.closedQueue];
    this.closedQueue.clear();
    return closed;
  }

  async openLocalTab(input: OpenLocalTabInput): Promise<LocalPhoneTabPresentation> {
    const tabId = input.tabId ?? createLocalTabId();
    const profileId = input.identity.kind === "profile" ? input.identity.profileId : null;
    if (this.tabs.has(tabId)) {
      this.unexpectedEvents.push(`duplicate openLocalTab(${tabId})`);
    }
    this.openCounts.set(tabId, (this.openCounts.get(tabId) ?? 0) + 1);
    const tab: FakeNativeTab = {
      tabId,
      profileId,
      openerTabId: input.openerTabId ?? null,
      deviceOwned: true,
      url: input.url ?? "about:blank",
      title: "",
      loading: true,
      pendingUrl: input.url ?? "about:blank",
      nativeGeneration: 1,
      residency: "retained",
    };
    this.tabs.set(tabId, tab);
    this.#notifyTab(tabId);
    this.#notifySync();
    return this.#presentation(tab);
  }

  async closeLocalTab(surfaceId: string): Promise<void> {
    const tabId = surfaceId as TabId;
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    this.tabs.delete(tabId);
    this.#notifyTab(tabId);
    this.#notifySync();
  }

  async applyHostClosedTabs(tabIds: readonly TabId[]): Promise<void> {
    for (const tabId of tabIds) {
      const tab = this.tabs.get(tabId);
      if (tab?.deviceOwned) {
        this.tabs.delete(tabId);
        this.onHostClosed?.(tabId);
        this.#notifyTab(tabId);
      }
    }
  }

  /** Simulate a user navigating a running page here. */
  navigate(tabId: TabId, url: string, title?: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.url = url;
    if (title !== undefined) tab.title = title;
    tab.loading = false;
    tab.pendingUrl = null;
    this.#notifyTab(tabId);
    this.#notifySync();
  }

  /** Simulate a title update on a running page here. */
  setTitle(tabId: TabId, title: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.title = title;
    tab.loading = false;
    this.#notifyTab(tabId);
    this.#notifySync();
  }

  /** Simulate a page run by an agent (non-deviceOwned) in a saved profile on this phone. */
  agentShow(tabId: TabId, profileId: BrowserProfileId, url: string, title: string): void {
    const existing = this.tabs.get(tabId);
    if (existing) {
      existing.url = url;
      existing.title = title;
      existing.loading = false;
      existing.pendingUrl = null;
      this.#notifyTab(tabId);
      this.#notifySync();
      return;
    }
    const tab: FakeNativeTab = {
      tabId,
      profileId,
      openerTabId: null,
      deviceOwned: false,
      url,
      title,
      loading: false,
      pendingUrl: null,
      nativeGeneration: 1,
      residency: "live",
    };
    this.tabs.set(tabId, tab);
    this.#notifyTab(tabId);
    this.#notifySync();
  }

  /** Home's `closeViewers` ends Home-managed (non-deviceOwned) agent pages when Home closes a tab. */
  closeManagedTab(tabId: TabId): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.deviceOwned) return;
    this.tabs.delete(tabId);
    this.#notifyTab(tabId);
    this.#notifySync();
  }

  /** Simulate a native page closing itself (e.g. window.close() / OOM on a pin). */
  pageEndedItself(tabId: TabId): void {
    const tab = this.tabs.get(tabId);
    if (!tab || !tab.deviceOwned) return;
    const kept = [...this.#endedListeners].some((listener) => listener(tabId));
    this.tabs.delete(tabId);
    if (!kept) this.closedQueue.add(tabId);
    this.#notifyTab(tabId);
    this.#notifySync();
  }
}

interface PendingSync {
  readonly id: number;
  readonly input: TabSyncLocalInput;
  readonly signal: AbortSignal | undefined;
  readonly resolver: PromiseWithResolvers<TabCommandResult>;
  applied: { result?: TabLocalSyncResult; error?: Error } | null;
}

type ModelResourcePageData = {
  readonly kind: "tab" | "tab-layout";
  readonly tabs: { readonly tabs: Tab[]; readonly layout: TabLayout; readonly complete: boolean };
};

interface PendingRead {
  readonly kind: "tab" | "tab-layout";
  readonly pages: { revision: string; data: ModelResourcePageData }[];
  readonly totalPages: number;
  nextPage: number;
  readonly resolver: PromiseWithResolvers<void>;
}

/**
 * Runs one randomized trace of `steps` operations against the real client store, sender,
 * TabsClient, PersonalResourceReads, fake phone browser, fake disk, and small real-rules Home.
 */
async function runOrder(seed: number, steps: number, capability: boolean): Promise<void> {
  const rand = rng(seed);
  const trace: string[] = [];
  const log = (entry: string) => trace.push(`${trace.length}: ${entry}`);
  const fail = (message: string): never => {
    throw new Error(
      `Seed ${seed} (cap=${capability}): ${message}\nTrace:\n${trace.slice(-40).join("\n")}`,
    );
  };
  const drainMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  const deploymentId = createId("deployment");
  const runnerId = RunnerIdSchema.parse(createId("runner"));
  const profileA = createId("browserProfile");
  const profileB = createId("browserProfile");
  const home = new ModelHome(capability, profileA, profileB);

  const guestIds = new Set<TabId>();
  const guestUrls = new Set<string>();
  const deletedProfileTabs = new Set<TabId>();
  let urlSeq = 0;
  let titleSeq = 0;
  const nextUrl = (prefix = "https://site.example/p") => `${prefix}${++urlSeq}`;
  const nextTitle = (prefix = "Title ") => `${prefix}${++titleSeq}`;

  // Ground-truth oracle for durable liveness:
  // A tab's existence is durable once either on Home or saved to disk (for non-Guest).
  const durableOpen = new Set<TabId>();
  const durableClosed = new Set<TabId>();

  // Fake disk holding the serialized SavedTabs payload (null = nothing saved yet).
  let diskJson: string | null = null;
  let diskDeviceId: DeviceId | null = null;

  // Per-launch client state.
  let tabs!: TabStore;
  let browser!: FakePhoneBrowser;
  let host!: HostClient;
  let snapshot!: HostSnapshot;
  let subscribers!: Set<() => void>;
  let detach!: () => void;
  let syncCalls = 0;
  let pendingSyncs: PendingSync[] = [];
  let syncSeq = 0;
  let pendingReads: PendingRead[] = [];
  let diskLoaded = true;
  let diskReadFailedOnce = false;
  let diskReadPending = null as (() => void) | null;
  /** Tabs closed via `client.closeTabs` on this process (for Finding 2 check). */
  const commandClosed = new Map<TabId, number>();
  /** Latest phone/agent navigation on THIS launch (cleared on kill) — catches Findings 1, 4, 6. */
  const launchUrl = new Map<TabId, { gen: number; url: string; nonEmptyTitle: string | null }>();
  /** Running deviceOwned pages we expect NOT to change address/close/reload unexpectedly. */
  const expectedRunning = new Map<TabId, { url: string; homeGen: number; opens: number }>();

  let lastSchemaCheckedJson: string | null = null;
  function verifyDiskNoGuest(): void {
    if (diskJson === null) return;
    if (diskJson !== lastSchemaCheckedJson) {
      const parsed = SavedTabsSchema.safeParse(JSON.parse(diskJson));
      if (!parsed.success) fail(`Saved disk JSON failed schema: ${parsed.error.message}`);
      lastSchemaCheckedJson = diskJson;
    }
    for (const gid of guestIds) {
      if (diskJson.includes(gid)) fail(`Guest tabId ${gid} leaked onto disk: ${diskJson}`);
    }
    for (const gurl of guestUrls) {
      if (diskJson.includes(gurl)) fail(`Guest URL ${gurl} leaked onto disk: ${diskJson}`);
    }
  }

  function verifyStepInvariants(): void {
    verifyDiskNoGuest();
    if (browser.unexpectedEvents.length) {
      fail(`Unexpected phone browser event: ${browser.unexpectedEvents.join("; ")}`);
    }

    // No tab shown twice in strip or layout.
    const ordered = tabs.strip.ordered;
    if (new Set(ordered).size !== ordered.length) {
      fail(`Duplicate tab in strip.ordered: ${ordered.join(",")}`);
    }
    const layoutIds = tabLayoutIds(tabs.layout);
    if (new Set(layoutIds).size !== layoutIds.length) {
      fail(`Duplicate tab in layout: ${layoutIds.join(",")}`);
    }

    // No resurrected tab right after closeTabs command succeeded (unless reopened on Home since).
    for (const [closedId, closedGen] of commandClosed) {
      const homeRow = home.rows.get(closedId);
      const reopened = homeRow && homeRow.closedAt === null && homeRow.generation > closedGen;
      if (reopened) {
        commandClosed.delete(closedId);
        continue;
      }
      if (tabs.strip.ordered.includes(closedId) || tabs.deviceTabs?.hasOpen(closedId)) {
        fail(
          `Finding 2: tab ${closedId} was closed via closeTabs() yet resurrected in strip/records`,
        );
      }
    }

    // Phone-owned URL & non-empty title on this launch must never revert at the same generation
    // (catches Finding 1 Races A1/A2, Finding 4 title wipe on wake, and Finding 6 delayed restore).
    let savedNow: ReturnType<NonNullable<TabStore["deviceTabs"]>["saved"]> | undefined;
    for (const [tabId, expected] of launchUrl) {
      const homeRow = home.rows.get(tabId);
      const closedOnHome =
        home.closedGuests.has(tabId) || (homeRow !== undefined && homeRow.closedAt !== null);
      const newerGen =
        homeRow !== undefined && homeRow.closedAt === null && homeRow.generation > expected.gen;
      if (closedOnHome || newerGen || deletedProfileTabs.has(tabId)) {
        launchUrl.delete(tabId);
        continue;
      }
      const shown = tabs.get(tabId);
      if (!shown || !tabs.strip.ordered.includes(tabId)) continue;
      if ((shown.generation ?? 1) > expected.gen) {
        launchUrl.delete(tabId);
        continue;
      }
      if (shown.url !== expected.url) {
        fail(
          `Finding 1/6: URL reverted for ${tabId} at gen ${expected.gen}: expected ${expected.url}, got ${shown.url}`,
        );
      }
      if (expected.nonEmptyTitle && shown.title === "") {
        fail(
          `Finding 4: Title wiped to "" for ${tabId} at gen ${expected.gen}: expected "${expected.nonEmptyTitle}"`,
        );
      }
      // Also check that persisted record state has not silently dropped/reverted a saved-profile move
      // (even while #localPatches still masks it on screen — catches Finding 1 Races A1/A2!).
      if (shown.profile !== null) {
        const liveRec = tabs.deviceTabs?.records.get(tabId);
        let savedUrl: string | undefined;
        if (liveRec) {
          savedUrl = liveRec.closed ? undefined : liveRec.tab.url;
        } else {
          if (savedNow === undefined) savedNow = tabs.deviceTabs?.saved() ?? null;
          savedUrl = savedNow?.tabs.find((t) => t.tabId === tabId)?.url;
        }
        if (savedUrl !== undefined && savedUrl !== expected.url) {
          fail(
            `Finding 1/6: saved() URL reverted for ${tabId} at gen ${expected.gen}: expected ${expected.url}, saved=${savedUrl}`,
          );
        }
      }
    }

    // Running page stability: a running deviceOwned page must not change address, close, or reload
    // unless its tab was closed (here or on Home), reopened to a newer generation, or profile deleted.
    for (const [tabId, expected] of expectedRunning) {
      const homeRow = home.rows.get(tabId);
      const closedOnHome =
        home.closedGuests.has(tabId) || (homeRow !== undefined && homeRow.closedAt !== null);
      const reopenedElsewhere =
        homeRow !== undefined && homeRow.closedAt === null && homeRow.generation > expected.homeGen;
      const profileDeleted = deletedProfileTabs.has(tabId);
      const live = browser.tabs.get(tabId);
      if (closedOnHome || reopenedElsewhere || profileDeleted) {
        if (!live) expectedRunning.delete(tabId);
        continue;
      }
      if (!live) {
        return fail(
          `Running page ${tabId} was unexpectedly closed while tab is still open at gen ${expected.homeGen}`,
        );
      }
      if (live.url !== expected.url) {
        fail(`Running page ${tabId} unexpectedly changed URL from ${expected.url} to ${live.url}`);
      }
      if ((browser.openCounts.get(tabId) ?? 0) !== expected.opens) {
        fail(
          `Running page ${tabId} loaded again unexpectedly (opens=${browser.openCounts.get(tabId)})`,
        );
      }
    }
  }

  function flushDisk(): void {
    if (!diskLoaded) {
      if (diskReadFailedOnce) {
        // Retry failed disk read on flush, matching ScopedPersonalStream.#writeTabs.
        diskReadFailedOnce = false;
        diskLoaded = true;
        if (diskJson !== null) {
          const parsed = SavedTabsSchema.parse(JSON.parse(diskJson));
          tabs.deviceTabs!.deviceId ??= diskDeviceId;
          tabs.deviceTabs!.restore(parsed);
          log("disk-read-retried-on-flush");
        }
      } else {
        return;
      }
    }
    const saved = tabs.deviceTabs!.saved();
    if (!saved) return;
    diskJson = JSON.stringify(saved);
    if (tabs.deviceTabs!.deviceId) diskDeviceId = tabs.deviceTabs!.deviceId;
    // Update durable oracle for non-Guest tabs now on disk.
    for (const id of saved.tabs.map((t) => t.tabId)) {
      if (!durableClosed.has(id)) durableOpen.add(id);
    }
    for (const rec of saved.records) {
      if (rec.closed) durableOpen.delete(rec.tab.tabId);
      else if (!durableClosed.has(rec.tab.tabId)) durableOpen.add(rec.tab.tabId);
    }
    verifyDiskNoGuest();
    log("flush-disk");
  }

  function startLaunch(diskMode: "immediate" | "delayed" | "fail-once", online: boolean): void {
    const deviceTabs = new DeviceTabs();
    deviceTabs.runnerId = runnerId;
    tabs = new TabStore();
    tabs.attachDeviceTabs(deviceTabs);
    browser = new FakePhoneBrowser(runnerId, [profileA, profileB]);
    browser.onHostClosed = (tabId) => log(`host-closed-native(${tabId})`);
    subscribers = new Set();
    pendingSyncs = [];
    pendingReads = [];
    commandClosed.clear();
    launchUrl.clear();
    expectedRunning.clear();
    diskReadPending = null;
    diskReadFailedOnce = false;
    diskLoaded = false;

    const currentProfiles = () =>
      [...home.validProfiles].map((id) => ({
        id,
        name: id === profileA ? "Saved" : "Work",
        homeRunnerId: runnerId,
      }));

    snapshot = {
      deploymentId,
      user: { id: "reader" },
      session: "authenticated",
      connection: online ? "connected" : "connecting",
      machines: online ? [{ id: home.phoneDeviceId, name: "Phone", selfRunnerId: runnerId }] : [],
      browserProfiles: currentProfiles(),
      loadedResources: online ? ["browser-profile", "machine"] : [],
      tabCloseGenerationAvailable: capability,
      tabs,
    } as unknown as HostSnapshot;

    const tabsClient = createTabsClient({
      store: tabs,
      dispatch: (command: TabCommand, signal?: AbortSignal) => {
        if (command.type === "tab.syncLocal") {
          syncCalls++;
          const resolver = Promise.withResolvers<TabCommandResult>();
          const { type: _type, idempotencyKey: _key, ...input } = command;
          const req: PendingSync = {
            id: ++syncSeq,
            input,
            signal,
            resolver,
            applied: null,
          };
          pendingSyncs.push(req);
          if (signal) {
            signal.addEventListener(
              "abort",
              () => {
                const idx = pendingSyncs.indexOf(req);
                if (idx >= 0) pendingSyncs.splice(idx, 1);
                resolver.reject(new DOMException("Aborted", "AbortError"));
              },
              { once: true },
            );
          }
          return resolver.promise;
        }
        if (command.type === "tab.close") {
          const { closed, layout } = home.closeTabs(command.tabIds);
          for (const id of closed) {
            durableOpen.delete(id);
            durableClosed.add(id);
          }
          return Promise.resolve({
            type: "tab.close",
            closed,
            failed: [],
            layout,
          } as unknown as TabCommandResult);
        }
        if (command.type === "tab.reopen") {
          const targetId = command.tabId;
          const row = targetId ? home.rows.get(targetId) : undefined;
          if (!targetId || !row) throw new Error("Nothing to reopen");
          const reopened = home.reopenTab(
            targetId,
            nextUrl("https://reopen.example/r"),
            nextTitle("Reopened "),
          );
          if (!reopened) throw new Error("Cannot reopen");
          durableClosed.delete(targetId);
          durableOpen.add(targetId);
          return Promise.resolve({
            type: "tab.reopen",
            tab: reopened,
            layout: home.layoutCopy(),
          } as unknown as TabCommandResult);
        }
        throw new Error(`Unexpected command ${command.type}`);
      },
    });

    host = {
      ...tabsClient,
      refresh: async () => {
        tabs.replaceRows(home.openTabs(), true);
        tabs.replaceLayout(home.layoutCopy());
      },
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
    } as unknown as HostClient;

    if (diskMode === "immediate") {
      diskLoaded = true;
      if (diskJson !== null) {
        tabs.deviceTabs!.deviceId ??= diskDeviceId;
        tabs.deviceTabs!.restore(SavedTabsSchema.parse(JSON.parse(diskJson)));
      }
    } else if (diskMode === "fail-once") {
      diskLoaded = false;
      diskReadFailedOnce = true;
    } else {
      diskLoaded = false;
      const savedAtLaunch = diskJson;
      const devAtLaunch = diskDeviceId;
      diskReadPending = () => {
        if (diskLoaded) return;
        diskLoaded = true;
        diskReadPending = null;
        if (savedAtLaunch !== null) {
          tabs.deviceTabs!.deviceId ??= devAtLaunch;
          tabs.deviceTabs!.restore(SavedTabsSchema.parse(JSON.parse(savedAtLaunch)));
          log("disk-read-resolved");
        }
      };
    }

    detach = bindLocalTabs(host, deploymentId, browser as unknown as PhoneBrowserManager);
    if (online) {
      tabs.deviceTabs!.deviceId = home.phoneDeviceId;
      notifyHost();
      startMultiPageRead("tab");
      startMultiPageRead("tab-layout");
    }
  }

  function notifyHost(): void {
    for (const listener of subscribers) listener();
  }

  function setConnected(online: boolean): void {
    const next = online ? "connected" : "connecting";
    if (snapshot.connection === next) return;
    snapshot = {
      ...snapshot,
      connection: next,
      ...(online
        ? {
            machines: [{ id: home.phoneDeviceId, name: "Phone", selfRunnerId: runnerId }],
            browserProfiles: [...home.validProfiles].map((id) => ({
              id,
              name: id === profileA ? "Saved" : "Work",
              homeRunnerId: runnerId,
            })),
            loadedResources: ["browser-profile", "machine"],
          }
        : {}),
    } as unknown as HostSnapshot;
    if (online) {
      tabs.deviceTabs!.deviceId = home.phoneDeviceId;
      startMultiPageRead("tab");
      startMultiPageRead("tab-layout");
    }
    notifyHost();
    log(online ? "connect" : "disconnect");
  }

  function applyPendingSyncToHome(req: PendingSync): void {
    if (req.applied) return;
    try {
      const result = home.syncLocal(req.input);
      req.applied = { result };
      // Update durable oracle for what Home accepted/closed.
      for (const tab of result.tabs) {
        durableClosed.delete(tab.tabId);
        durableOpen.add(tab.tabId);
      }
      const closedInput = req.input.closedTabs?.map((c) => c.tabId) ?? req.input.closedTabIds ?? [];
      for (const id of closedInput) {
        const row = home.rows.get(id);
        if (!row) {
          durableOpen.delete(id);
        } else if (home.closedGuests.has(id) || row.closedAt !== null) {
          browser.closeManagedTab(id);
          durableOpen.delete(id);
          durableClosed.add(id);
        }
      }
      for (const id of result.closeTabIds) {
        durableOpen.delete(id);
      }
    } catch (error) {
      req.applied = { error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  function finishPendingSync(index: number, mode: "answer" | "lose-after-effect"): void {
    const req = pendingSyncs.splice(index, 1)[0];
    if (!req) return;
    applyPendingSyncToHome(req);
    if (mode === "lose-after-effect") {
      req.resolver.reject(new Error("Answer lost after Home applied"));
      log(`sync#${req.id}-lost-after-effect`);
    } else if (req.applied?.error) {
      req.resolver.reject(req.applied.error);
      log(`sync#${req.id}-rejected`);
    } else {
      const res = req.applied!.result!;
      req.resolver.resolve({ type: "tab.syncLocal", ...res });
      log(
        `sync#${req.id}-answered(tabs=${req.input.tabs.length},closed=${(req.input.closedTabs ?? req.input.closedTabIds ?? []).length},closeTabIds=[${res.closeTabIds.join(",")}],rev=${res.layout.revision})`,
      );
    }
  }

  function startMultiPageRead(kind: "tab" | "tab-layout"): void {
    const rev = `${home.resourceRev}.boot.0`;
    if (kind === "tab") {
      const all = home.openTabs();
      const mid = Math.ceil(all.length / 2);
      const firstPage: ModelResourcePageData = {
        kind: "tab",
        tabs: {
          tabs: all.slice(0, mid),
          layout: { revision: 0, items: [] },
          complete: mid >= all.length,
        },
      };
      pendingReads.push({
        kind,
        pages: [{ revision: rev, data: firstPage }],
        totalPages: mid < all.length ? 2 : 1,
        nextPage: 1,
        resolver: Promise.withResolvers<void>(),
      });
      log(`start-read-${kind}(p1@${home.resourceRev})`);
    } else {
      const layout = home.layoutCopy();
      const mid = Math.ceil(layout.items.length / 2);
      const firstPage: ModelResourcePageData = {
        kind: "tab-layout",
        tabs: {
          tabs: [],
          layout: { revision: layout.revision, items: layout.items.slice(0, mid) },
          complete: mid >= layout.items.length,
        },
      };
      pendingReads.push({
        kind,
        pages: [{ revision: rev, data: firstPage }],
        totalPages: mid < layout.items.length ? 2 : 1,
        nextPage: 1,
        resolver: Promise.withResolvers<void>(),
      });
      log(`start-read-${kind}(p1@rev${layout.revision})`);
    }
  }

  function deliverPendingRead(index: number, partial = false): void {
    const read = pendingReads.splice(index, 1)[0];
    if (!read) return;
    if (read.kind === "tab") {
      if (partial) {
        const first = read.pages[0]!.data;
        if (first.kind === "tab") {
          log(`deliver-partial-tab-rows(${first.tabs.tabs.length})`);
          tabs.replaceRows(first.tabs.tabs as Tab[], false);
        }
        return;
      }
      if (read.nextPage < read.totalPages) {
        const all = home.openTabs();
        const mid = Math.ceil(all.length / 2);
        read.pages.push({
          revision: `${home.resourceRev}.boot.0`,
          data: {
            kind: "tab",
            tabs: { tabs: all.slice(mid), layout: { revision: 0, items: [] }, complete: true },
          },
        });
      }
      const torn = read.pages.some((p) => p.revision !== read.pages.at(-1)!.revision);
      if (torn) {
        log(`dropped-torn-tab-rows`);
        return;
      }
      const merged = mergeResourceItems(
        [],
        read.pages.flatMap((p) => (p.data.kind === "tab" ? (p.data.tabs.tabs as Tab[]) : [])),
        (t) => t.tabId,
      );
      log(`deliver-tab-rows(${merged.length})`);
      tabs.replaceRows(merged, true);
    } else {
      if (read.nextPage < read.totalPages) {
        const layout = home.layoutCopy();
        const mid = Math.ceil(layout.items.length / 2);
        read.pages.push({
          revision: `${home.resourceRev}.boot.0`,
          data: {
            kind: "tab-layout",
            tabs: {
              tabs: [],
              layout: { revision: layout.revision, items: layout.items.slice(mid) },
              complete: true,
            },
          },
        });
      }
      const layouts = read.pages.flatMap((p) =>
        p.data.kind === "tab-layout" ? [p.data.tabs.layout] : [],
      );
      const last = layouts.at(-1)!;
      if (layouts.every((l) => l.revision === last.revision)) {
        log(`deliver-tab-layout(rev${last.revision})`);
        tabs.replaceLayout({
          ...last,
          items: mergeResourceItems(
            [],
            layouts.flatMap((l) => l.items),
            (item) => (item.kind === "tab" ? item.tabId : item.group.groupId),
          ),
        });
      } else {
        log(`dropped-torn-tab-layout`);
      }
    }
  }

  function phoneOwnedVisibleTabs(): Tab[] {
    return tabs.strip.ordered.flatMap((id) => {
      const t = tabs.get(id);
      return t &&
        t.kind === "page" &&
        ((t.computer.computerId as string) === runnerId ||
          t.computer.computerId === home.phoneDeviceId)
        ? [t]
        : [];
    });
  }

  // Half of orders begin from an already-used phone with 1-2 tabs synced on Home and saved on disk.
  if (rand.chance(0.5)) {
    const initialCount = 1 + rand.int(2);
    const seedTabs: Tab[] = [];
    for (let i = 0; i < initialCount; i++) {
      const tabId = createLocalTabId();
      const url = nextUrl("https://seed.example/s");
      const title = nextTitle("Seed ");
      const res = home.syncLocal({
        runnerId,
        tabs: [{ tabId, profileId: profileA, url, title, generation: 1 }],
      });
      seedTabs.push(...res.tabs);
      durableOpen.add(tabId);
    }
    diskDeviceId = home.phoneDeviceId;
    diskJson = JSON.stringify(
      SavedTabsSchema.parse({
        tabs: seedTabs,
        layout: home.layoutCopy(),
        records: [],
      }),
    );
    startLaunch(rand.pick(["immediate", "delayed", "fail-once"] as const), rand.chance(0.5));
  } else {
    startLaunch("immediate", rand.chance(0.5));
  }

  try {
    for (let step = 0; step < steps; step++) {
      const roll = rand.int(100);
      if (roll < 10) {
        // Open tab on phone (saved profile, Guest, or occasionally deleted profile).
        const isGuest = rand.chance(0.25);
        const url = nextUrl(isGuest ? "https://guest.secret/" : "https://page.example/p");
        const existingIds = [...tabs.rows.keys()];
        const openerTabId =
          existingIds.length && rand.chance(0.35) ? rand.pick(existingIds) : undefined;
        const target = isGuest
          ? {
              kind: "page" as const,
              computerId: DeviceIdSchema.parse(runnerId),
              guest: true as const,
              url,
            }
          : { kind: "page" as const, profileId: rand.chance(0.75) ? profileA : profileB, url };
        const opened = openOnPhone(host, target, openerTabId ? { openerTabId } : undefined);
        if (opened) {
          if (isGuest) {
            guestIds.add(opened.tabId);
            guestUrls.add(url);
          } else if ("profileId" in target && !home.validProfiles.has(target.profileId)) {
            deletedProfileTabs.add(opened.tabId);
          }
          await opened.opened;
          const title = nextTitle(isGuest ? "GuestSecret " : "Page ");
          browser.setTitle(opened.tabId, title);
          launchUrl.set(opened.tabId, { gen: 1, url, nonEmptyTitle: title });
          expectedRunning.set(opened.tabId, {
            url,
            homeGen: 1,
            opens: browser.openCounts.get(opened.tabId) ?? 1,
          });
          log(`open-here(${opened.tabId}, guest=${isGuest})`);
        }
      } else if (roll < 24) {
        // Navigate or change title of a running deviceOwned page here.
        const running = [...browser.tabs.values()].filter((t) => t.deviceOwned);
        if (running.length) {
          const picked = rand.pick(running);
          const isGuest = picked.profileId === null;
          if (rand.chance(0.7)) {
            const url = nextUrl(isGuest ? "https://guest.secret/nav" : "https://page.example/nav");
            const title = rand.chance(0.8)
              ? nextTitle(isGuest ? "GuestTitle " : "Nav ")
              : undefined;
            if (isGuest) guestUrls.add(url);
            browser.navigate(picked.tabId, url, title);
            const curGen = tabs.get(picked.tabId)?.generation ?? 1;
            const prevTitle =
              title ?? launchUrl.get(picked.tabId)?.nonEmptyTitle ?? (picked.title || null);
            launchUrl.set(picked.tabId, { gen: curGen, url, nonEmptyTitle: prevTitle || null });
            const exp = expectedRunning.get(picked.tabId);
            if (exp) exp.url = url;
            log(`nav-here(${picked.tabId} -> ${url})`);
          } else {
            const title = rand.chance(0.85) ? nextTitle(isGuest ? "GuestTitle " : "Title ") : "";
            browser.setTitle(picked.tabId, title);
            const cur = launchUrl.get(picked.tabId);
            if (cur && title) cur.nonEmptyTitle = title;
            log(`title-here(${picked.tabId} -> "${title}")`);
          }
        }
      } else if (roll < 32) {
        // Close a phone tab here.
        const candidates = phoneOwnedVisibleTabs();
        if (candidates.length) {
          const tab = rand.pick(candidates);
          expectedRunning.delete(tab.tabId);
          launchUrl.delete(tab.tabId);
          await closeOnPhone(host, tab.tabId);
          log(`close-here(${tab.tabId})`);
        }
      } else if (roll < 38) {
        // Wake an at-rest phone tab here, or reopen a closed tab via client.reopenTab, or end a pinned page.
        const sub = rand.int(3);
        const atRest = phoneOwnedVisibleTabs().filter(
          (t) => !browser.tabs.has(t.tabId) && t.profile !== null,
        );
        const closedSaved = [...home.rows.values()].filter(
          (r) => r.closedAt !== null && r.profile !== null,
        );
        const pinnedRunning = [...browser.tabs.values()].filter(
          (t) => t.deviceOwned && tabs.strip.pinned.includes(t.tabId),
        );
        if (sub === 0 && atRest.length) {
          const tab = rand.pick(atRest);
          const prevTitle = tab.title || null;
          reopenOnPhone(host, tab);
          await drainMicrotasks();
          if (browser.tabs.has(tab.tabId)) {
            launchUrl.set(tab.tabId, {
              gen: tab.generation ?? 1,
              url: tab.url ?? "about:blank",
              nonEmptyTitle: prevTitle,
            });
            expectedRunning.set(tab.tabId, {
              url: tab.url ?? "about:blank",
              homeGen: tab.generation ?? 1,
              opens: browser.openCounts.get(tab.tabId) ?? 1,
            });
            log(`wake-here(${tab.tabId}, gen=${tab.generation ?? 1})`);
          }
        } else if (sub === 1 && snapshot.connection === "connected" && closedSaved.length) {
          const row = rand.pick(closedSaved);
          await host.reopenTab(row.tabId);
          log(`reopen-here-rpc(${row.tabId})`);
        } else if (sub === 2 && pinnedRunning.length) {
          const tab = rand.pick(pinnedRunning);
          expectedRunning.delete(tab.tabId);
          browser.pageEndedItself(tab.tabId);
          log(`ended-pin(${tab.tabId})`);
        }
      } else if (roll < 43) {
        // Close a tab via client.closeTabs (command with #ahead — Finding 2!).
        const openIds = [...tabs.rows.keys()].filter((id) => {
          const row = home.rows.get(id);
          return row && row.closedAt === null;
        });
        if (snapshot.connection === "connected" && openIds.length) {
          const tabId = rand.pick(openIds);
          const homeGen = home.rows.get(tabId)!.generation;
          expectedRunning.delete(tabId);
          launchUrl.delete(tabId);
          browser.closeManagedTab(tabId);
          await host.closeTabs([tabId]);
          commandClosed.set(tabId, homeGen);
          log(`close-via-command(${tabId})`);
        }
      } else if (roll < 50) {
        // Another device: close, reopen, open Mac tab, regroup, or pin.
        const action = rand.int(5);
        const homeOpen = home.openTabs();
        if (action === 0 && homeOpen.length) {
          const tab = rand.pick(homeOpen);
          home.closeTabs([tab.tabId]);
          browser.closeManagedTab(tab.tabId);
          durableOpen.delete(tab.tabId);
          durableClosed.add(tab.tabId);
          log(`other-close(${tab.tabId})`);
        } else if (action === 1) {
          const closedSaved = [...home.rows.values()].filter(
            (r) => r.closedAt !== null && r.profile !== null,
          );
          if (closedSaved.length) {
            const row = rand.pick(closedSaved);
            const reopened = home.reopenTab(
              row.tabId,
              nextUrl("https://reopen.example/o"),
              nextTitle("Reopened "),
            );
            if (reopened) {
              durableClosed.delete(row.tabId);
              durableOpen.add(row.tabId);
              log(`other-reopen(${row.tabId}, gen=${reopened.generation})`);
            }
          } else if (homeOpen.some((t) => t.profile !== null)) {
            const tab = rand.pick(homeOpen.filter((t) => t.profile !== null));
            const reopened = home.closeAndReopen(
              tab.tabId,
              nextUrl("https://reopen.example/cr"),
              nextTitle("Reopened "),
            );
            if (reopened) {
              browser.closeManagedTab(tab.tabId);
              durableClosed.delete(tab.tabId);
              durableOpen.add(tab.tabId);
              log(`other-close-reopen(${tab.tabId}, gen=${reopened.generation})`);
            }
          }
        } else if (action === 2 && homeOpen.length < 10) {
          const mac = home.openMacTab(nextUrl("https://mac.example/m"), nextTitle("Mac "));
          durableOpen.add(mac.tabId);
          log(`other-open-mac(${mac.tabId})`);
        } else if (action === 3 && homeOpen.length) {
          const tab = rand.pick(homeOpen);
          home.regroup(tab.tabId);
          log(`other-regroup(${tab.tabId})`);
        } else if (action === 4) {
          const pinnable = homeOpen.filter((t) => t.profile !== null);
          if (pinnable.length) {
            const tab = rand.pick(pinnable);
            home.togglePin(tab.tabId);
            log(`other-pin(${tab.tabId})`);
          }
        }
      } else if (roll < 55) {
        // Agent runs/navigates a page on this phone in a saved profile (when connected).
        const phoneSaved = home
          .openTabs()
          .filter((t) => t.computer.computerId === home.phoneDeviceId && t.profile !== null);
        if (snapshot.connection === "connected" && phoneSaved.length) {
          const tab = rand.pick(phoneSaved);
          const running = browser.tabs.get(tab.tabId);
          if (!running || !running.deviceOwned) {
            const url = nextUrl("https://agent.example/a");
            const title = nextTitle("Agent ");
            home.agentNavigate(tab.tabId, url, title);
            browser.agentShow(tab.tabId, tab.profile!.profileId, url, title);
            launchUrl.set(tab.tabId, { gen: tab.generation ?? 1, url, nonEmptyTitle: title });
            log(`agent-nav(${tab.tabId} -> ${url})`);
          }
        }
      } else if (roll < 64) {
        // Toggle connection.
        setConnected(snapshot.connection !== "connected");
      } else if (roll < 76) {
        // Advance sender debounce timer and/or deliver/reorder/lose in-flight syncLocalTabs.
        await vi.advanceTimersByTimeAsync(100);
        if (pendingSyncs.length) {
          const idx = rand.int(pendingSyncs.length);
          const mode = rand.int(4);
          if (mode === 0) {
            // Apply on Home now, keep answer delayed!
            applyPendingSyncToHome(pendingSyncs[idx]!);
            log(`sync#${pendingSyncs[idx]!.id}-applied-delayed`);
          } else if (mode === 1) {
            finishPendingSync(idx, "lose-after-effect");
          } else {
            finishPendingSync(idx, "answer");
          }
          await drainMicrotasks();
        }
      } else if (roll < 88) {
        // Start or deliver separate/partial/multi-page list or layout reads.
        if (pendingReads.length && rand.chance(0.6)) {
          const idx = rand.int(pendingReads.length);
          deliverPendingRead(idx, rand.chance(0.25));
        } else if (snapshot.connection === "connected") {
          startMultiPageRead(rand.chance(0.5) ? "tab" : "tab-layout");
        }
      } else if (roll < 94) {
        // Flush disk or resolve delayed disk read.
        if (diskReadPending && rand.chance(0.6)) {
          diskReadPending();
        } else {
          flushDisk();
        }
      } else {
        // Kill app at any step and restart from what was actually on disk!
        if (rand.chance(0.5)) flushDisk();
        detach();
        // Reset durableOpen for tabs that were neither on Home nor on disk when killed.
        const savedIds = new Set<TabId>();
        if (diskJson !== null) {
          const parsed = SavedTabsSchema.parse(JSON.parse(diskJson));
          for (const t of parsed.tabs) savedIds.add(t.tabId);
          for (const entry of parsed.records) {
            if (!entry.closed) savedIds.add(entry.tab.tabId);
          }
        }
        for (const id of durableOpen) {
          const onHome = home.rows.get(id)?.closedAt === null;
          if (!onHome && !savedIds.has(id)) durableOpen.delete(id);
        }
        const diskMode = rand.pick(["immediate", "delayed", "fail-once"] as const);
        const startOnline = rand.chance(0.5);
        log(`kill-and-restart(disk=${diskMode}, online=${startOnline})`);
        startLaunch(diskMode, startOnline);
      }

      verifyStepInvariants();
    }

    // === AT REST: connected, disk resolved, everything answered, full reads delivered ===
    if (diskReadPending) diskReadPending();
    if (!diskLoaded) flushDisk();
    setConnected(true);

    // Drain all pending reads, syncs, timers, and deliver fresh Home rows & layout until quiet.
    for (let round = 0; round < 12; round++) {
      const callsBefore = syncCalls;
      const revBefore = home.layout.revision;
      await vi.advanceTimersByTimeAsync(round === 0 ? 150 : 2_000);
      while (pendingSyncs.length) finishPendingSync(0, "answer");
      await Promise.resolve();
      // Drop stale in-flight reads and deliver fresh Home list + layout (both orders).
      pendingReads.length = 0;
      if (round % 2 === 0) {
        tabs.replaceRows(home.openTabs(), true);
        tabs.replaceLayout(home.layoutCopy());
      } else {
        tabs.replaceLayout(home.layoutCopy());
        tabs.replaceRows(home.openTabs(), true);
      }
      await vi.advanceTimersByTimeAsync(150);
      while (pendingSyncs.length) finishPendingSync(0, "answer");
      await Promise.resolve();
      if (round >= 1 && syncCalls === callsBefore && home.layout.revision === revBefore) break;
    }
    flushDisk();
    verifyStepInvariants();

    // Check convergence: phone and Home have identical tabs, addresses, titles, generations!
    const homeTabs = home.openTabs();
    const phoneOrder = tabs.strip.ordered.filter((id) => !deletedProfileTabs.has(id));
    const homeOrder = homeTabs.map((t) => t.tabId);
    if (phoneOrder.join(",") !== homeOrder.join(",")) {
      fail(
        `At-rest tab order mismatch: phone=[${phoneOrder.join(",")}] home=[${homeOrder.join(",")}]`,
      );
    }
    for (const homeTab of homeTabs) {
      const phoneTab = tabs.get(homeTab.tabId);
      if (!phoneTab) return fail(`At-rest missing tab ${homeTab.tabId} on phone`);
      if (phoneTab.url !== homeTab.url) {
        fail(
          `At-rest URL mismatch for ${homeTab.tabId}: phone=${phoneTab.url} home=${homeTab.url}`,
        );
      }
      if (phoneTab.title !== homeTab.title) {
        fail(
          `At-rest title mismatch for ${homeTab.tabId}: phone="${phoneTab.title}" home="${homeTab.title}"`,
        );
      }
      if ((phoneTab.generation ?? 1) !== (homeTab.generation ?? 1)) {
        fail(
          `At-rest generation mismatch for ${homeTab.tabId}: phone=${phoneTab.generation} home=${homeTab.generation}`,
        );
      }
    }

    // Check liveness oracle: every durable open tab is present, no durable closed tab is present.
    const homeOpenSet = new Set(homeOrder);
    for (const id of durableOpen) {
      if (!durableClosed.has(id) && !deletedProfileTabs.has(id) && !homeOpenSet.has(id)) {
        fail(`At-rest durable open tab ${id} disappeared`);
      }
    }
    for (const id of durableClosed) {
      if (!durableOpen.has(id) && (homeOpenSet.has(id) || tabs.get(id) !== undefined)) {
        fail(`At-rest closed tab ${id} resurrected`);
      }
    }

    // Check sender is silent at rest.
    const beforeSilence = syncCalls;
    await vi.advanceTimersByTimeAsync(35_000);
    if (pendingSyncs.length || syncCalls !== beforeSilence) {
      fail(`Sender not silent at rest: +${syncCalls - beforeSilence} calls`);
    }
  } finally {
    detach();
  }
}

describe("saved tabs random-order model", () => {
  const startSeed = Number(process.env.SAVED_TABS_MODEL_START ?? 10_000);
  const totalRuns = Number(process.env.SAVED_TABS_MODEL_RUNS ?? 2_000);
  const stepsPerRun = Number(process.env.SAVED_TABS_MODEL_STEPS ?? 45);

  it("finding 1 (Race A1): keeps an accepted move when another command bumps layout revision first", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deploymentId = createId("deployment");
    const runnerId = RunnerIdSchema.parse(createId("runner"));
    const profileId = createId("browserProfile");
    const home = new ModelHome(true, profileId, createId("browserProfile"));
    const tabs = new TabStore();
    tabs.attachDeviceTabs(new DeviceTabs());
    const browser = new FakePhoneBrowser(runnerId, [profileId]);
    const tabA = createLocalTabId();
    const tabX = createLocalTabId();
    const seeded = home.syncLocal({
      runnerId,
      tabs: [
        { tabId: tabA, profileId, url: "https://a.example/1", title: "A1", generation: 1 },
        { tabId: tabX, profileId, url: "https://x.example/1", title: "X1", generation: 1 },
      ],
    });
    tabs.replaceRows(seeded.tabs, true);
    tabs.replaceLayout(seeded.layout);
    tabs.deviceTabs!.deviceId = home.phoneDeviceId;
    const gate = Promise.withResolvers<void>();
    const snapshot = {
      deploymentId,
      user: { id: "reader" },
      session: "authenticated",
      connection: "connected",
      machines: [{ id: home.phoneDeviceId, name: "Phone", selfRunnerId: runnerId }],
      browserProfiles: [{ id: profileId, name: "Saved", homeRunnerId: runnerId }],
      loadedResources: ["browser-profile", "machine"],
      tabCloseGenerationAvailable: true,
      tabs,
    } as unknown as HostSnapshot;
    const host = {
      ...createTabsClient({
        store: tabs,
        dispatch: async (cmd) => {
          if (cmd.type === "tab.syncLocal") {
            const { type: _t, idempotencyKey: _k, ...input } = cmd;
            const res = home.syncLocal(input);
            await gate.promise;
            return { type: "tab.syncLocal", ...res };
          }
          if (cmd.type === "tab.close") {
            const { closed, layout } = home.closeTabs(cmd.tabIds);
            return { type: "tab.close", closed, failed: [], layout } as unknown as TabCommandResult;
          }
          throw new Error(`Unexpected ${cmd.type}`);
        },
      }),
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
    } as unknown as HostClient;
    const detach = bindLocalTabs(host, deploymentId, browser as unknown as PhoneBrowserManager);
    try {
      await browser.openLocalTab({
        tabId: tabA,
        url: "https://a.example/1",
        identity: { kind: "profile", profileId },
      });
      browser.navigate(tabA, "https://a.example/2", "A2");
      await vi.advanceTimersByTimeAsync(100);
      // Concurrent close of tabX bumps layout revision before syncLocalTabs answers.
      await host.closeTabs([tabX]);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(100);
      // Verify saved state did not revert tabA to url1.
      const saved = tabs.deviceTabs!.saved()!;
      const savedEntry =
        saved.records.find((e) => e.tab.tabId === tabA)?.tab ??
        saved.tabs.find((t) => t.tabId === tabA);
      expect(savedEntry?.url).toBe("https://a.example/2");
      expect(tabs.get(tabA)?.url).toBe("https://a.example/2");
    } finally {
      detach();
    }
  });

  it("finding 1 (Race A2): keeps an accepted move when an in-flight tab read lands afterward", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deploymentId = createId("deployment");
    const runnerId = RunnerIdSchema.parse(createId("runner"));
    const profileId = createId("browserProfile");
    const home = new ModelHome(true, profileId, createId("browserProfile"));
    const tabs = new TabStore();
    tabs.attachDeviceTabs(new DeviceTabs());
    const browser = new FakePhoneBrowser(runnerId, [profileId]);
    const tabA = createLocalTabId();
    const seeded = home.syncLocal({
      runnerId,
      tabs: [{ tabId: tabA, profileId, url: "https://a.example/1", title: "A1", generation: 1 }],
    });
    const staleRows = structuredClone(seeded.tabs);
    const staleLayout = structuredClone(seeded.layout);
    tabs.deviceTabs!.restore({ tabs: staleRows, layout: staleLayout, records: [] });
    tabs.deviceTabs!.deviceId = home.phoneDeviceId;
    const snapshot = {
      deploymentId,
      user: { id: "reader" },
      session: "authenticated",
      connection: "connecting",
      machines: [{ id: home.phoneDeviceId, name: "Phone", selfRunnerId: runnerId }],
      browserProfiles: [{ id: profileId, name: "Saved", homeRunnerId: runnerId }],
      loadedResources: ["browser-profile", "machine"],
      tabCloseGenerationAvailable: true,
      tabs,
    } as unknown as HostSnapshot;
    const subs = new Set<() => void>();
    const host = {
      ...createTabsClient({
        store: tabs,
        dispatch: async (cmd) => {
          if (cmd.type === "tab.syncLocal") {
            const { type: _t, idempotencyKey: _k, ...input } = cmd;
            return { type: "tab.syncLocal", ...home.syncLocal(input) };
          }
          throw new Error(`Unexpected ${cmd.type}`);
        },
      }),
      getSnapshot: () => snapshot,
      subscribe: (l: () => void) => {
        subs.add(l);
        return () => subs.delete(l);
      },
    } as unknown as HostClient;
    const detach = bindLocalTabs(host, deploymentId, browser as unknown as PhoneBrowserManager);
    try {
      await browser.openLocalTab({
        tabId: tabA,
        url: "https://a.example/1",
        identity: { kind: "profile", profileId },
      });
      browser.navigate(tabA, "https://a.example/2", "A2");
      // Reconnect: syncLocalTabs answers first, then the in-flight stale tab read lands.
      snapshot.connection = "connected";
      for (const l of subs) l();
      await vi.advanceTimersByTimeAsync(150);
      tabs.replaceLayout(staleLayout);
      tabs.replaceRows(staleRows, true);
      const saved = tabs.deviceTabs!.saved()!;
      const savedEntry =
        saved.records.find((e) => e.tab.tabId === tabA)?.tab ??
        saved.tabs.find((t) => t.tabId === tabA);
      expect(savedEntry?.url).toBe("https://a.example/2");
      expect(tabs.get(tabA)?.url).toBe("https://a.example/2");
    } finally {
      detach();
    }
  });

  it("finding 2: a pending move never resurrects a tab closed by closeTabs while #ahead is active", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deploymentId = createId("deployment");
    const runnerId = RunnerIdSchema.parse(createId("runner"));
    const profileId = createId("browserProfile");
    const home = new ModelHome(true, profileId, createId("browserProfile"));
    const tabs = new TabStore();
    tabs.attachDeviceTabs(new DeviceTabs());
    const browser = new FakePhoneBrowser(runnerId, [profileId]);
    const tabA = createLocalTabId();
    const tabB = createLocalTabId();
    const seeded = home.syncLocal({
      runnerId,
      tabs: [
        { tabId: tabA, profileId, url: "https://a.example/1", title: "A1", generation: 1 },
        { tabId: tabB, profileId, url: "https://b.example/1", title: "B1", generation: 1 },
      ],
    });
    tabs.replaceRows(seeded.tabs, true);
    tabs.replaceLayout(seeded.layout);
    tabs.deviceTabs!.deviceId = home.phoneDeviceId;
    const snapshot = {
      deploymentId,
      user: { id: "reader" },
      session: "authenticated",
      connection: "connected",
      machines: [{ id: home.phoneDeviceId, name: "Phone", selfRunnerId: runnerId }],
      browserProfiles: [{ id: profileId, name: "Saved", homeRunnerId: runnerId }],
      loadedResources: ["browser-profile", "machine"],
      tabCloseGenerationAvailable: true,
      tabs,
    } as unknown as HostSnapshot;
    const host = {
      ...createTabsClient({
        store: tabs,
        dispatch: async (cmd) => {
          if (cmd.type === "tab.close") {
            const { closed, layout } = home.closeTabs(cmd.tabIds);
            return { type: "tab.close", closed, failed: [], layout } as unknown as TabCommandResult;
          }
          if (cmd.type === "tab.syncLocal") {
            const { type: _t, idempotencyKey: _k, ...input } = cmd;
            return { type: "tab.syncLocal", ...home.syncLocal(input) };
          }
          throw new Error(`Unexpected ${cmd.type}`);
        },
      }),
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
    } as unknown as HostClient;
    const detach = bindLocalTabs(host, deploymentId, browser as unknown as PhoneBrowserManager);
    try {
      await browser.openLocalTab({
        tabId: tabA,
        url: "https://a.example/1",
        identity: { kind: "profile", profileId },
      });
      browser.navigate(tabA, "https://a.example/2", "A2");
      // Before the 80ms debounce fires, closeTabs closes tabA via #ahead.
      await host.closeTabs([tabA]);
      expect(tabs.get(tabA)).toBeUndefined();
      expect(tabs.strip.ordered).toEqual([tabB]);
    } finally {
      detach();
    }
  });

  it("finding 6: a delayed disk restore never overwrites a newer synced online move at the same generation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deploymentId = createId("deployment");
    const runnerId = RunnerIdSchema.parse(createId("runner"));
    const profileId = createId("browserProfile");
    const home = new ModelHome(true, profileId, createId("browserProfile"));
    const tabA = createLocalTabId();
    const seeded = home.syncLocal({
      runnerId,
      tabs: [{ tabId: tabA, profileId, url: "https://a.example/1", title: "A1", generation: 1 }],
    });
    // Disk holds an offline move to urlOld from a previous launch.
    const oldStore = new TabStore();
    oldStore.attachDeviceTabs(new DeviceTabs());
    oldStore.replaceRows(seeded.tabs, true);
    oldStore.replaceLayout(seeded.layout);
    oldStore.deviceTabs!.note(
      tabA,
      "https://a.example/old",
      "Old",
      seeded.tabs[0]!,
      1,
      seeded.layout,
    );
    const savedOnDisk = SavedTabsSchema.parse(
      JSON.parse(JSON.stringify(oldStore.deviceTabs!.saved())),
    );

    // New launch connects before disk read resolves; user moves tabA to urlNew online and syncs.
    const tabs = new TabStore();
    tabs.attachDeviceTabs(new DeviceTabs());
    tabs.replaceRows(seeded.tabs, true);
    tabs.replaceLayout(seeded.layout);
    tabs.deviceTabs!.deviceId = home.phoneDeviceId;
    const browser = new FakePhoneBrowser(runnerId, [profileId]);
    const snapshot = {
      deploymentId,
      user: { id: "reader" },
      session: "authenticated",
      connection: "connected",
      machines: [{ id: home.phoneDeviceId, name: "Phone", selfRunnerId: runnerId }],
      browserProfiles: [{ id: profileId, name: "Saved", homeRunnerId: runnerId }],
      loadedResources: ["browser-profile", "machine"],
      tabCloseGenerationAvailable: true,
      tabs,
    } as unknown as HostSnapshot;
    const host = {
      ...createTabsClient({
        store: tabs,
        dispatch: async (cmd) => {
          if (cmd.type === "tab.syncLocal") {
            const { type: _t, idempotencyKey: _k, ...input } = cmd;
            return { type: "tab.syncLocal", ...home.syncLocal(input) };
          }
          throw new Error(`Unexpected ${cmd.type}`);
        },
      }),
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
    } as unknown as HostClient;
    const detach = bindLocalTabs(host, deploymentId, browser as unknown as PhoneBrowserManager);
    try {
      await browser.openLocalTab({
        tabId: tabA,
        url: "https://a.example/1",
        identity: { kind: "profile", profileId },
      });
      browser.navigate(tabA, "https://a.example/new", "New");
      await vi.advanceTimersByTimeAsync(150);
      expect(home.rows.get(tabA)?.url).toBe("https://a.example/new");
      expect(tabs.deviceTabs!.records.get(tabA)?.tab.url).toBe("https://a.example/new");

      expect(savedOnDisk.records).toHaveLength(1);
      // Delayed disk restore now lands with urlOld!
      tabs.deviceTabs!.restore(savedOnDisk);
      expect(tabs.get(tabA)?.url).toBe("https://a.example/new");
      await vi.advanceTimersByTimeAsync(250);
      expect(tabs.get(tabA)?.url).toBe("https://a.example/new");
      expect(home.rows.get(tabA)?.url).toBe("https://a.example/new");
    } finally {
      detach();
    }
  });

  const shardCount = 4;
  it.each([0, 1, 2, 3])(
    `holds all invariants across shard %i/4 of ${totalRuns} random orders (capability on & off)`,
    async (shard) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      for (let i = shard; i < totalRuns; i += shardCount) {
        const seed = startSeed + i;
        await runOrder(seed, stepsPerRun, seed % 2 === 0);
      }
    },
  );
});
