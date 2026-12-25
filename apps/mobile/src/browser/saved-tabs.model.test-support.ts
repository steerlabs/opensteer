import {
  createId,
  createLocalTabId,
  deriveBrowserSecurityState,
  DeviceIdSchema,
  tabGroupOf,
  tabLayoutIds,
  tabReopenedSince,
  withOpenedTab,
  withoutTabs,
  withTab,
  type BrowserProfileId,
  type RunnerId,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import {
  TabSyncLocalInputSchema,
  type LocalTabDescriptor,
  type TabLocalSyncResult,
  type TabSyncLocalInput,
} from "@opensteer/protocol/tabs";
import type { LocalPhoneTabPresentation, OpenLocalTabInput } from "../phone-browser/state.js";

/** What a Home takes out of a title before it keeps it. */
export const clean = (title: string) => title.replaceAll("\u202e", "").slice(0, 1024);

export type HomeRow = Tab & { generation: number; closed: boolean };
type Page = {
  readonly tabId: TabId;
  readonly profileId: BrowserProfileId | null;
  readonly generation: number;
  readonly openerTabId: TabId | null;
  readonly deviceOwned: boolean;
  url: string;
  title: string;
  loading: boolean;
};

/**
 * The Home's rules for a phone's tabs, as `TabStore.syncLocal` and `TabService` have them. Each
 * close and each reopening counts the generation up, and so does a pin that lets go of a page that
 * ended. The layout's revision moves only with the tabs it lists and their order.
 */
export class ModelHome {
  readonly phone = { computerId: DeviceIdSchema.parse(createId("device")), name: "Phone" };
  readonly mac = { computerId: DeviceIdSchema.parse(createId("device")), name: "Mac" };
  /** This phone's profiles, by name. */
  readonly profiles = new Map<string, string>();
  rows = new Map<TabId, HomeRow>();
  closedGuests = new Set<TabId>();
  layout: TabLayout = { revision: 1, items: [] };
  /** One run of its history. An update or a restore begins another. */
  epoch = 1;
  #clock = 0;

  /** `generations`: whether it takes the generation a close was made at, and answers per tab. */
  constructor(readonly generations: boolean) {}

  #now = () => new Date(Date.UTC(2026, 11, 20) + ++this.#clock * 10).toISOString();
  #place(items: TabLayout["items"]) {
    const kept = items.filter((item) => item.kind === "tab" || item.group.tabIds.length);
    if (JSON.stringify(kept) !== JSON.stringify(this.layout.items))
      this.layout = { revision: this.layout.revision + 1, items: kept };
  }
  #without = (...tabIds: TabId[]) => withoutTabs(this.layout.items, new Set(tabIds));

  isOpen = (tabId: TabId) => this.rows.get(tabId)?.closed === false;
  open(): Tab[] {
    return tabLayoutIds(this.layout).map((tabId) => {
      const { closed: _closed, ...tab } = this.rows.get(tabId)!;
      return { ...tab, groupId: tabGroupOf(this.layout, tabId) };
    });
  }

  add(tab: Pick<Tab, "tabId" | "url" | "title" | "computer" | "profile">, opener?: TabId | null) {
    const at = this.#now();
    this.rows.set(tab.tabId, {
      kind: "page",
      state: "open",
      groupId: null,
      openedBy: "person",
      usedBy: [],
      generation: 1,
      createdAt: at,
      updatedAt: at,
      closed: false,
      ...tab,
    });
    this.#place(
      opener && this.isOpen(opener)
        ? withOpenedTab(this.layout.items, tab.tabId, opener)
        : withTab(this.layout.items, tab.tabId),
    );
  }
  close(tabId: TabId) {
    const row = this.rows.get(tabId)!;
    this.#place(this.#without(tabId));
    if (row.profile) this.#set(tabId, { closed: true, generation: row.generation + 1 });
    else {
      this.closedGuests.add(tabId);
      this.rows.delete(tabId);
    }
  }
  reopen(tabId: TabId, url: string, title: string) {
    const { generation } = this.rows.get(tabId)!;
    this.#set(tabId, { closed: false, generation: generation + 1, state: "open", url, title });
    this.#place(withTab(this.layout.items, tabId));
  }
  move = (tabId: TabId, url: string, title: string) => this.#set(tabId, { url, title });
  /** A pin's page ended by itself: the tab stays, asleep until a page is opened in it again. */
  letGo(tabId: TabId) {
    const { generation } = this.rows.get(tabId)!;
    this.#set(tabId, { generation: generation + 1, state: "asleep" });
  }
  wake = (tabId: TabId) => this.#set(tabId, { state: "open" });
  #set = (tabId: TabId, patch: Partial<HomeRow>) =>
    this.rows.set(tabId, { ...this.rows.get(tabId)!, ...patch, updatedAt: this.#now() });

  /** Into the one group, or out of it, or to the pins and back. */
  arrange(tabId: TabId, to: "group" | "pin") {
    const { items } = this.layout;
    const pinned = items.some((item) => item.kind === "tab" && item.tabId === tabId && item.pinned);
    const rest = this.#without(tabId);
    const group = rest.find((item) => item.kind === "group");
    if (to === "pin" && this.rows.get(tabId)?.profile && !pinned)
      return this.#place([{ kind: "tab", tabId, pinned: true }, ...rest]);
    if (to === "pin" || tabGroupOf(this.layout, tabId))
      return this.#place([...rest, { kind: "tab", tabId }]);
    const tabIds = [...(group?.group.tabIds ?? []), tabId];
    const named = { groupId: createId("tabGroup"), name: "Trip", color: "blue", collapsed: false };
    this.#place([
      ...rest.filter((item) => item !== group),
      { kind: "group", group: { ...(group?.group ?? (named as never)), tabIds } },
    ]);
  }
  deleteProfile(profileId: string) {
    this.profiles.delete(profileId);
    const gone = [...this.rows.values()].filter((row) => row.profile?.profileId === profileId);
    this.#place(this.#without(...gone.map((row) => row.tabId)));
    for (const row of gone) this.rows.delete(row.tabId);
  }
  /** Puts back what it is now, whenever it is called. */
  backup() {
    const now = [[...this.rows], [...this.closedGuests], this.layout, [...this.profiles]] as const;
    const held = structuredClone(now);
    return () => {
      const [rows, guests, layout, profiles] = structuredClone(held);
      for (const [id, name] of profiles) this.profiles.set(id, name);
      this.rows = new Map(rows);
      this.closedGuests = new Set(guests);
      this.layout = layout as TabLayout;
    };
  }

  syncLocal(raw: TabSyncLocalInput): TabLocalSyncResult {
    const input = TabSyncLocalInputSchema.parse(raw);
    const known = (id: string | null) => id === null || this.profiles.has(id);
    if (!this.generations && input.tabs.some((tab) => !known(tab.profileId)))
      throw new Error("404: This browser profile is unavailable.");
    if (!this.generations && input.closedTabs) throw new Error("400: Unknown field.");
    const closes = new Map([
      ...(input.closedTabIds ?? []).map((id) => [id, Infinity] as const),
      ...(input.closedTabs ?? []).map((tab) => [tab.tabId, tab.generation] as const),
    ]);
    for (const [tabId, generation] of closes)
      if (this.isOpen(tabId) && !tabReopenedSince(this.rows.get(tabId)!.generation, generation))
        this.close(tabId);
    const synced: TabId[] = [];
    const closeTabIds: TabId[] = [];
    for (const entry of input.tabs) {
      const { tabId } = entry;
      if (closes.has(tabId)) continue;
      const row = this.rows.get(tabId);
      const title = clean(entry.title);
      if (!known(entry.profileId) || this.closedGuests.has(tabId) || row?.closed)
        closeTabIds.push(tabId);
      else synced.push(tabId);
      if (closeTabIds.includes(tabId) || (row && row.generation > (entry.generation ?? Infinity)))
        continue;
      if (!row) {
        const { profileId } = entry;
        const profile = profileId && { profileId, name: this.profiles.get(profileId)! };
        const added = { tabId, title, url: entry.url, computer: this.phone };
        this.add({ ...added, profile: profile || null }, entry.openerTabId);
      } else if (row.title !== title || row.url !== entry.url) this.move(tabId, entry.url, title);
    }
    const tabs = this.open().filter((tab) => synced.includes(tab.tabId));
    return { tabs, layout: structuredClone(this.layout), closeTabIds };
  }
}

/** `PhoneBrowserManager` as the sender of this phone's tabs sees it, its pages without a view. */
export class ModelBrowser {
  readonly pages = new Map<TabId, Page>();
  readonly opening = new Map<
    TabId,
    { readonly generation: number; cancelled: boolean; end(works: boolean): void }
  >();
  /** How often each tab's page was loaded. */
  readonly loads = new Map<TabId, number>();
  /** Whether a page now takes its time to open. */
  slow = false;
  readonly #ready: Set<string>;
  readonly #closed = new Set<TabId>();
  readonly #tabs = new Map<string, Set<() => void>>();
  readonly #sync = new Set<() => void>();
  readonly #profiles = new Set<() => void>();
  readonly #ended = new Set<(tabId: TabId) => boolean>();

  constructor(
    readonly runnerId: RunnerId,
    profiles: Iterable<string>,
  ) {
    this.#ready = new Set(profiles);
  }

  readyLocalProfileIds = () => this.#ready;
  onLocalSyncNeeded = (listener: () => void) => listen(this.#sync, listener);
  onLocalProfilesChanged = (listener: () => void) => listen(this.#profiles, listener);
  onLocalPageEnded = (keeps: (tabId: TabId) => boolean) => listen(this.#ended, keeps);
  subscribeTab = (tabId: string, listener: () => void) => {
    if (!this.#tabs.has(tabId)) this.#tabs.set(tabId, new Set());
    return listen(this.#tabs.get(tabId)!, listener);
  };
  #changed(tabId: TabId, sync = true) {
    for (const listener of this.#tabs.get(tabId) ?? []) listener();
    if (!sync) return;
    queueMicrotask(() => {
      for (const listener of this.#sync) listener();
    });
  }

  tabGeneration(id: string) {
    const tabId = id as TabId;
    const page = this.pages.get(tabId);
    if (page) return page.deviceOwned ? page.generation : undefined;
    const opening = this.opening.get(tabId);
    return opening?.cancelled ? undefined : opening?.generation;
  }
  getTabPresentation(tabId: string): LocalPhoneTabPresentation | null {
    const page = this.pages.get(tabId as TabId);
    if (!page) return null;
    return {
      surfaceId: page.tabId,
      nativeGeneration: 1,
      state: "retained",
      live: false,
      mount: false,
      title: page.title,
      url: page.url,
      loading: page.loading,
      navigationFailed: false,
      pendingUrl: page.loading ? page.url : null,
      progress: null,
      navigationError: null,
      residency: "retained",
      security: deriveBrowserSecurityState(page.url),
      history: null,
      isGuest: page.profileId === null,
      profileId: page.profileId,
      canGoBack: false,
      pageColor: null,
      canGoForward: false,
      documentId: "document",
      geometryRevision: 1,
      dialog: null,
      dialogDefault: "",
    };
  }
  localPresentation = (_deploymentId: string, tabId: string) =>
    this.pages.has(tabId as TabId) ? { sessionId: "local", surfaceId: tabId } : null;
  listLocalTabs(includeManaged = false) {
    return [...this.pages.values()]
      .filter((page) => page.deviceOwned || (includeManaged && page.profileId))
      .map((page) => ({
        ...this.getTabPresentation(page.tabId)!,
        ...(page.deviceOwned ? {} : { managed: true as const }),
      }));
  }
  describeLocalTabs(): LocalTabDescriptor[] {
    return [...this.pages.values()]
      .filter((page) => page.deviceOwned)
      .map(({ tabId, profileId, openerTabId, generation, url, title, loading }) => ({
        tabId,
        profileId,
        guestContextId: profileId === null ? "guest" : null,
        openerTabId,
        generation,
        url,
        title,
        pendingUrl: loading ? url : null,
        progress: null,
        navigationError: null,
        residency: "retained",
      }));
  }
  takeLocalClosures() {
    const closed = [...this.#closed];
    this.#closed.clear();
    return closed;
  }

  async openLocalTab(input: OpenLocalTabInput) {
    const tabId = input.tabId!;
    if (this.pages.has(tabId) || this.opening.has(tabId)) throw new Error("Already used.");
    this.loads.set(tabId, (this.loads.get(tabId) ?? 0) + 1);
    const gate = Promise.withResolvers<boolean>();
    const { generation = 1 } = input;
    const opening = { generation, cancelled: false, end: gate.resolve };
    this.opening.set(tabId, opening);
    if (!this.slow) gate.resolve(true);
    const works = await gate.promise;
    this.opening.delete(tabId);
    this.#changed(tabId);
    if (opening.cancelled || !works) throw new Error("The tab closed while opening.");
    this.pages.set(tabId, {
      tabId,
      profileId: input.identity.kind === "profile" ? input.identity.profileId : null,
      generation,
      openerTabId: input.openerTabId ?? null,
      deviceOwned: true,
      url: input.url!,
      title: "",
      loading: true,
    });
    return this.getTabPresentation(tabId)!;
  }
  #end(tabId: TabId, tell: boolean) {
    const opening = this.opening.get(tabId);
    if (opening) opening.cancelled = true;
    if (!this.pages.delete(tabId)) return;
    if (tell) this.#closed.add(tabId);
    this.#changed(tabId, tell);
  }
  closeLocalTab = async (tabId: string) => this.#end(tabId as TabId, true);
  async applyHostClosedTabs(tabIds: readonly TabId[]) {
    for (const tabId of tabIds) this.#end(tabId, false);
  }
  /** The Home ends the page of a tab it runs here itself. */
  endManaged(tabId: TabId) {
    if (this.pages.get(tabId)?.deviceOwned !== false) return;
    this.#end(tabId, false);
    this.#changed(tabId);
  }
  /** As `window.close()` in the page. */
  endItself(tabId: TabId) {
    const kept = [...this.#ended].some((keeps) => keeps(tabId));
    this.#end(tabId, !kept);
  }
  eraseProfile(profileId: string) {
    if (!this.#ready.delete(profileId)) return;
    for (const page of this.pages.values())
      if (page.profileId === profileId) this.#end(page.tabId, page.deviceOwned);
    for (const listener of this.#profiles) listener();
  }
  go(tabId: TabId, url: string, title: string) {
    Object.assign(this.pages.get(tabId)!, { url, title, loading: false });
    this.#changed(tabId);
  }
  /** An agent's page in one of this phone's profiles, which the Home runs. */
  runForAgent(tab: Tab, url: string, title: string) {
    if (!this.pages.has(tab.tabId))
      this.pages.set(tab.tabId, {
        tabId: tab.tabId,
        profileId: tab.profile!.profileId,
        generation: tab.generation ?? 1,
        openerTabId: null,
        deviceOwned: false,
        url,
        title,
        loading: false,
      });
    this.go(tab.tabId, url, title);
  }
}

function listen<Listener>(listeners: Set<Listener>, listener: Listener) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Small and deterministic (mulberry32), so an order can be run again from its seed. */
export function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}
export const newTabId = createLocalTabId;
