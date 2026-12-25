import {
  createTabsClient,
  SavedTabsSchema,
  TabStore,
  withoutHome,
  type HostClient,
  type HostSnapshot,
  type SavedTabs,
  type TabRecord,
} from "@opensteer/client/host";
import {
  createId,
  DeviceIdSchema,
  pinnedTabIds,
  RunnerIdSchema,
  tabReopenedSince,
  type TabId,
} from "@opensteer/core";
import type { TabCommand, TabCommandResult, TabSyncLocalInput } from "@opensteer/protocol/tabs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhoneBrowserManager } from "../phone-browser/manager.js";
import { bindLocalTabs, closeOnPhone, openOnPhone, reopenOnPhone } from "./local-tabs.js";
import {
  clean,
  ModelBrowser,
  ModelHome,
  newTabId,
  random,
} from "./saved-tabs.model.test-support.js";

/*
 * Random orders of what a person does on the phone, what happens elsewhere, and what a connection,
 * a disk and a killed app do to both, over the real tab store, sender and commands. Every rule is
 * checked after each step; at the end the phone and its Home must hold the same tabs.
 *
 * An order fails with its seed. `SAVED_TABS_MODEL_START=<seed> SAVED_TABS_MODEL_RUNS=1` runs it
 * alone. A long run wants `--testTimeout`.
 */

const start = Number(process.env.SAVED_TABS_MODEL_START ?? 1);
const runs = Number(process.env.SAVED_TABS_MODEL_RUNS ?? 800);
const steps = Number(process.env.SAVED_TABS_MODEL_STEPS ?? 45);
const shards = 4;

afterEach(() => vi.useRealTimers());

type Request = {
  readonly input: TabSyncLocalInput;
  readonly signal: AbortSignal | undefined;
  readonly answer: PromiseWithResolvers<TabCommandResult>;
  heard?: () => TabCommandResult;
};
/** What a tab showed last on this phone, in this run of the app. */
type Shown = { readonly generation: number; readonly url: string; readonly title: string };

class Order {
  readonly #random;
  readonly #home: ModelHome;
  readonly #deploymentId = createId("deployment");
  readonly #runnerId = RunnerIdSchema.parse(createId("runner"));
  readonly #kept = createId("browserProfile");
  /** The Home may delete this one. */
  readonly #other = createId("browserProfile");
  #count = 0;

  /** The tabs there must be in the end: neither fewer nor more. */
  readonly #live = new Set<TabId>();
  /** An older Home closes a tab whatever has become of it, so either end is right. */
  readonly #unsure = new Set<TabId>();
  /** Closed here, by the generation it had: it must not show again. */
  readonly #closed = new Map<TabId, number>();
  readonly #shown = new Map<TabId, Shown>();
  readonly #running = new Map<TabId, { readonly generation: number; readonly loads: number }>();
  /** Pages the phone could not open since the connection last changed. */
  readonly #failed = new Set<TabId>();
  readonly #guests = new Set<TabId>();
  /** Where Guest pages went and what they were called. */
  readonly #secrets = new Set<string>();
  /** The tabs of the profile the Home may delete. */
  readonly #ofOther = new Set<TabId>();
  /** The generation the phone had of a tab when an agent's page of it came. */
  readonly #met = new Map<TabId, number | undefined>();
  /** Where a tab last was when it closed elsewhere, by the generation it then had. */
  readonly #left = new Map<string, number>();

  #disk: { json: string; epoch: number; deviceId: string | null } | null = null;
  /** The disk as this run of the app reads it: at once, later, or not at the first try. */
  #unread: "later" | "failed" | null = null;
  #epoch = 1;
  /** A rule that broke in the middle of an event. */
  #wrong: string | null = null;
  #restore: (() => void) | null = null;

  #store!: TabStore;
  #browser!: ModelBrowser;
  #host!: HostClient;
  #snapshot!: HostSnapshot;
  #detach!: () => void;
  #listeners = new Set<() => void>();
  #requests: Request[] = [];
  /** Sent on a connection that dropped. The Home may still hear them, after newer ones. */
  #late: Request[] = [];
  #declared: TabSyncLocalInput[] = [];
  /** When the reply to the command being sent arrives. */
  #reply = Promise.resolve();
  /** The Home closed these at a command, and its reply is still on the way. */
  #replies: { readonly tabId: TabId; land(): Promise<void> }[] = [];
  readonly #reads = new Map<string, () => void>();

  constructor(seed: number) {
    this.#random = random(seed);
    this.#home = new ModelHome(seed % 2 === 0);
    this.#home.profiles.set(this.#kept, "Saved").set(this.#other, "Work");
  }

  // What the app does.

  get #online() {
    return this.#snapshot.connection === "connected";
  }
  #tell(patch: Partial<HostSnapshot>) {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }
  #bind() {
    this.#detach = bindLocalTabs(
      this.#host,
      this.#deploymentId,
      this.#browser as unknown as PhoneBrowserManager,
    );
  }
  /** A new client, as after a launch or a switch between two Homes. Pages may be running already. */
  #open(online: boolean, disk: "read" | "later" | "failed") {
    this.#store = new TabStore();
    this.#store.useDeviceTabs({ runnerId: this.#runnerId });
    this.#listeners = new Set();
    this.#requests = [];
    this.#replies = [];
    this.#reads.clear();
    this.#epoch = this.#disk?.epoch ?? this.#home.epoch;
    this.#snapshot = {
      deploymentId: this.#deploymentId,
      user: { id: "reader" },
      session: "authenticated",
      connection: "connecting",
      machines: [],
      browserProfiles: this.#profiles(),
      loadedResources: [],
      tabCloseGenerationAvailable: this.#home.generations,
      tabs: this.#store,
    } as unknown as HostSnapshot;
    this.#host = {
      ...createTabsClient({
        store: this.#store,
        dispatch: (command, signal) => this.#dispatch(command, signal),
      }),
      getSnapshot: () => this.#snapshot,
      subscribe: (listener: () => void) => {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
      },
    } as unknown as HostClient;
    this.#unread = disk === "read" ? null : disk;
    if (disk === "read") this.#readDisk();
    this.#bind();
    if (online) this.#connect();
  }
  #profiles = () =>
    [...this.#home.profiles].map(([id, name]) => ({ id, name, homeRunnerId: this.#runnerId }));

  #readDisk() {
    this.#unread = null;
    if (!this.#disk) return;
    const saved = SavedTabsSchema.parse(JSON.parse(this.#disk.json));
    // The Home's list, and where its count stood, are of the history they were saved in.
    const { epoch } = this.#online ? this.#home : this.#disk;
    const known = this.#disk.epoch === epoch ? saved : withoutHome(saved);
    this.#store.restoreDeviceTabs(
      known,
      this.#disk.deviceId ? DeviceIdSchema.parse(this.#disk.deviceId) : null,
    );
  }
  #save() {
    if (this.#unread === "later") return;
    if (this.#unread) this.#readDisk();
    const saved = this.#store.deviceTabs!.saved();
    if (!saved) return;
    const { deviceId } = this.#store.deviceTabs!;
    this.#disk = { json: JSON.stringify(saved), epoch: this.#epoch, deviceId };
    const closes = new Set(saved.records.flatMap((held) => (held.closed ? [held.tab.tabId] : [])));
    for (const { tab, closed } of this.#store.deviceTabs!.records.values())
      if (closed && !closes.has(tab.tabId)) this.#wrong = `the close of ${tab.tabId} is not saved`;
  }
  #connect() {
    if (this.#epoch !== this.#home.epoch) this.#newHistory();
    this.#failed.clear();
    this.#store.useDeviceTabs({ deviceId: this.#home.phone.computerId });
    if (this.#random.chance(0.5)) this.#store.markInventoryStale();
    this.#tell({
      connection: "connected",
      machines: [
        { ...this.#home.phone, id: this.#home.phone.computerId, selfRunnerId: this.#runnerId },
      ],
    } as unknown as Partial<HostSnapshot>);
    for (const kind of ["rows", "layout", "profiles"] as const) this.#read(kind);
  }
  #disconnect() {
    this.#failed.clear();
    this.#tell({ connection: "connecting" });
  }
  /** The same person, and a Home whose earlier history says nothing any more. */
  #newHistory() {
    this.#epoch = this.#home.epoch;
    this.#store.clear(true);
    // The client takes no reply that was asked for in the history before.
    this.#replies = [];
    this.#reads.clear();
    this.#detach();
    this.#snapshot = { ...this.#snapshot, loadedResources: [] };
    this.#bind();
  }
  /** One read of a kind at a time, answered as the Home was when it was asked. */
  #read(kind: "rows" | "layout" | "profiles") {
    const { layout } = structuredClone({ layout: this.#home.layout });
    // The Home may not reach this phone just now, and says so of its tabs.
    const away = this.#random.chance(0.3) && { state: "unavailable" as const };
    const rows = structuredClone(this.#home.open()).map((row) =>
      row.computer.computerId === this.#home.phone.computerId ? { ...row, ...away } : row,
    );
    const profiles = this.#profiles();
    this.#reads.set(kind, () => {
      if (kind === "rows") this.#store.replaceRows(rows, true);
      else if (kind === "layout") this.#store.replaceLayout(layout);
      else
        this.#tell({
          browserProfiles: profiles,
          loadedResources: ["browser-profile"],
        } as unknown as Partial<HostSnapshot>);
    });
  }

  #dispatch(command: TabCommand, signal?: AbortSignal): Promise<TabCommandResult> {
    if (command.type === "tab.syncLocal") {
      const { type: _type, idempotencyKey: _key, ...input } = command;
      const request: Request = { input, signal, answer: Promise.withResolvers() };
      this.#declared.push(input);
      this.#requests.push(request);
      signal?.addEventListener("abort", () => {
        this.#requests = this.#requests.filter((held) => held !== request);
        if (!request.heard) this.#late.push(request);
        request.answer.reject(new Error("The connection dropped."));
      });
      return request.answer.promise;
    }
    if (command.type === "tab.close") {
      const closed = command.tabIds.filter(this.#home.isOpen);
      for (const tabId of closed) this.#endOnHome(tabId);
      const { layout } = structuredClone({ layout: this.#home.layout });
      return this.#reply.then(() => ({ type: "tab.close", closed, failed: [], layout }) as never);
    }
    if (command.type !== "tab.reopen") throw new Error(`Unexpected ${command.type}`);
    this.#reopenOnHome(command.tabId!);
    const tab = this.#home.open().find((row) => row.tabId === command.tabId);
    const { layout } = structuredClone({ layout: this.#home.layout });
    return Promise.resolve({ type: "tab.reopen", tab, layout } as never);
  }
  /** The Home does as it is asked, once, whether or not its answer arrives. */
  #hear(request: Request) {
    if (request.heard) return;
    const open = new Set(this.#home.open().map((tab) => tab.tabId));
    try {
      const result = this.#home.syncLocal(request.input);
      this.#overtaken();
      request.heard = () => ({ type: "tab.syncLocal", ...structuredClone(result) }) as never;
      for (const tabId of open) if (!this.#home.isOpen(tabId)) this.#browser.endManaged(tabId);
    } catch (error) {
      request.heard = () => {
        throw error;
      };
    }
  }
  #hearLate(request: Request) {
    this.#late = this.#late.filter((held) => held !== request);
    // Whether a tab exists was settled without it, one way or the other. Either end is right.
    const { closedTabs = [], closedTabIds = [], tabs } = request.input;
    for (const { tabId } of tabs) if (!this.#home.rows.has(tabId)) this.#unsure.add(tabId);
    for (const tabId of [...closedTabIds, ...closedTabs.map((tab) => tab.tabId)])
      this.#unsure.add(tabId);
    this.#hear(request);
  }
  async #answer(request: Request, arrives: boolean) {
    this.#requests = this.#requests.filter((held) => held !== request);
    this.#hear(request);
    try {
      if (!arrives) throw new Error("The answer was lost.");
      request.answer.resolve(request.heard!());
    } catch (error) {
      request.answer.reject(error);
    }
    await turn();
  }

  // What must be true.

  #end(tabId: TabId) {
    this.#live.delete(tabId);
    this.#running.delete(tabId);
    this.#shown.delete(tabId);
  }
  #closeHere(tabId: TabId, generation: number) {
    const row = this.#home.rows.get(tabId);
    // Opened again elsewhere, and not heard of here yet: that one was not closed.
    if (row && !row.closed && tabReopenedSince(row.generation, generation)) {
      if (!this.#home.generations) this.#unsure.add(tabId);
    } else this.#end(tabId);
    this.#shown.delete(tabId);
    this.#closed.set(tabId, generation);
  }
  #endOnHome(tabId: TabId) {
    const { generation, url } = this.#home.rows.get(tabId)!;
    // A Home put back from a backup can count less than the phone already does.
    const here = this.#store.deviceTabs!.records.get(tabId)?.tab.generation ?? 0;
    this.#left.set(url!, Math.max(generation, here));
    this.#home.close(tabId);
    this.#overtaken();
    // An agent's page ends over another connection than the list comes by: before it, or after.
    if (this.#random.chance(0.5)) this.#browser.endManaged(tabId);
    this.#live.delete(tabId);
  }
  #reopenOnHome(tabId: TabId) {
    this.#home.reopen(tabId, this.#url("reopened"), this.#title());
    this.#overtaken();
    this.#live.add(tabId);
    const { generation } = this.#home.rows.get(tabId)!;
    // A close still to be told ends this one too: on an older Home, or where a restored one counts
    // the same generations again.
    const told = (record: TabRecord) =>
      record.closed &&
      (!this.#home.generations || !tabReopenedSince(generation, record.tab.generation));
    if (this.#known().some((record) => record.tab.tabId === tabId && told(record)))
      this.#unsure.add(tabId);
    // Opened after what was closed here, even where a restored Home counts it no higher.
    else this.#closed.delete(tabId);
  }
  /** Closed in an earlier run, which is not read yet, and in use again now: either end is right. */
  #usedAgain(tabId: TabId) {
    const unread = this.#unread ? this.#saved() : [];
    if (unread.some(({ closed, tab }) => closed && tab.tabId === tabId)) this.#unsure.add(tabId);
  }
  /** The app or the Home forgot something: what lives is what is left to say so. */
  #recount(records: readonly TabRecord[]) {
    this.#live.clear();
    for (const tab of this.#home.open()) this.#live.add(tab.tabId);
    const { closedGuests, generations, profiles, rows } = this.#home;
    for (const { closed, tab } of records) {
      const { tabId } = tab;
      const row = rows.get(tabId);
      if (!closed) {
        const kept = tab.profile ? profiles.has(tab.profile.profileId) : !closedGuests.has(tabId);
        if (!row && kept) this.#live.add(tabId);
      } else if (row && !row.closed) {
        if (!tabReopenedSince(row.generation, tab.generation)) this.#live.delete(tabId);
        else if (!generations) this.#unsure.add(tabId);
      }
    }
    const pages = [...this.#browser.pages.values()].filter((page) => page.deviceOwned);
    const coming = [...this.#browser.opening].filter(([, opening]) => !opening.cancelled);
    for (const [tabId] of [...pages.map((page) => [page.tabId] as const), ...coming]) {
      const ended = this.#home.closedGuests.has(tabId) || this.#home.rows.has(tabId);
      if (!ended && (!this.#ofOther.has(tabId) || this.#home.profiles.has(this.#other)))
        this.#live.add(tabId);
    }
  }
  /**
   * After a restore the Home's count can pass what this phone last saw before the Home hears of a
   * tab opened since the backup. That tab then looks like one closed elsewhere: either end is right.
   */
  #overtaken() {
    const { closedGuests, layout, rows } = this.#home;
    for (const record of this.#known()) {
      const { tabId } = record.tab;
      const at = (!record.closed && record.at) || Infinity;
      if (at <= layout.revision && !rows.has(tabId) && !closedGuests.has(tabId))
        this.#unsure.add(tabId);
    }
  }
  #saved = (): SavedTabs["records"] =>
    this.#disk ? SavedTabsSchema.parse(JSON.parse(this.#disk.json)).records : [];
  /** What this phone holds of its tabs, read from the disk already or not. */
  #known = (): readonly TabRecord[] => [
    ...(this.#unread ? this.#saved() : []),
    ...this.#store.deviceTabs!.records.values(),
  ];

  /** Of a Guest tab nothing is saved but that it was closed, until the Home has heard so. */
  #leak() {
    if (!this.#disk) return null;
    for (const secret of this.#secrets)
      if (this.#disk.json.includes(JSON.stringify(secret)))
        return `a Guest's ${secret} is on the disk`;
    const { tabs, layout, records } = JSON.parse(this.#disk.json) as SavedTabs;
    const elsewhere = JSON.stringify([tabs, layout]);
    for (const tabId of this.#guests) {
      const record = records.find(({ tab }) => tab.tabId === tabId);
      const bare = { closed: true, tab: { tabId, generation: 1 } };
      if (elsewhere.includes(tabId) || (record && JSON.stringify(record) !== JSON.stringify(bare)))
        return `more of Guest ${tabId} is on the disk than its close`;
    }
    return null;
  }
  #check() {
    this.#overtaken();
    const { ordered } = this.#store.strip;
    if (new Set(ordered).size !== ordered.length) return "a tab is listed twice";
    const wrong = this.#wrong ?? this.#leak();
    if (wrong) return wrong;
    const away = this.#own().find((tab) => tab.state === "unavailable");
    if (away) return `${away.tabId} is out of reach on its own phone`;
    for (const [tabId, generation] of this.#closed) {
      const tab = ordered.includes(tabId) && this.#store.get(tabId);
      const row = this.#home.rows.get(tabId);
      // Opened again elsewhere: it is there, if only its new row has not arrived yet.
      const again = row && !row.closed && tabReopenedSince(row.generation, generation);
      if (again || this.#unsure.has(tabId)) this.#closed.delete(tabId);
      else if (tab && !tabReopenedSince(tab.generation ?? 1, generation))
        return `${tabId} was closed and shows again`;
      else if (tab) this.#closed.delete(tabId);
    }
    const { records } = this.#store.deviceTabs!;
    for (const { tabId, url, generation = 1 } of [
      ...this.#store.rows.values(),
      ...this.#home.open(),
    ])
      if (
        generation > (this.#left.get(url!) ?? Infinity) &&
        // A page that came before the phone knew of the tab passes for one of what it hears first.
        !(this.#met.has(tabId) && this.#met.get(tabId) === undefined)
      )
        return `${tabId} is where it was before it was closed elsewhere: ${url}`;
    for (const [tabId, was] of this.#shown) {
      const row = this.#home.rows.get(tabId);
      // Heard to be closed elsewhere. Should it come back, it starts from where the Home has it.
      if (!records.has(tabId) && (!row || row.generation > was.generation))
        this.#shown.delete(tabId);
      const tab = ordered.includes(tabId) && this.#store.get(tabId);
      if (!tab || (tab.generation ?? 1) > was.generation) continue;
      if (tab.url !== was.url) return `${tabId} went back from ${was.url} to ${tab.url}`;
      if (was.title && !tab.title) return `${tabId} lost its title`;
      const record = records.get(tabId);
      if (record && !record.closed && record.tab.url !== was.url) return `${tabId} is saved wrong`;
    }
    for (const [tabId, was] of this.#running) {
      const row = this.#home.rows.get(tabId);
      if (
        (row && (row.closed || row.generation > was.generation)) ||
        // Of before the Home was restored, when the tab had been opened again.
        (records.get(tabId)?.tab.generation ?? 1) > was.generation ||
        this.#home.closedGuests.has(tabId) ||
        this.#unsure.has(tabId) ||
        !this.#live.has(tabId)
      ) {
        if (!this.#browser.pages.has(tabId)) this.#running.delete(tabId);
      } else if (!this.#browser.pages.has(tabId)) return `the page of ${tabId} was closed`;
      else if (this.#browser.loads.get(tabId) !== was.loads) return `${tabId} loaded again`;
    }
    return null;
  }

  // What happens. Each answers what it did, or nothing where there was nothing to do it to.

  #url = (kind: string) => `https://${kind}.example/${++this.#count}`;
  #title = () => `Title ${++this.#count}${this.#random.chance(0.3) ? "\u202e" : ""}`;
  #own = () =>
    this.#store.strip.ordered.flatMap((tabId) => {
      const tab = this.#store.get(tabId)!;
      const { computerId } = tab.computer;
      return computerId === this.#home.phone.computerId || String(computerId) === this.#runnerId
        ? [tab]
        : [];
    });
  #some = <T>(items: Iterable<T>): T | undefined => {
    const all = [...items];
    return all.length ? this.#random.pick(all) : undefined;
  };
  #move(tabId: TabId, generation: number, url: string, title: string) {
    this.#browser.go(tabId, url, title);
    const before = this.#shown.get(tabId)?.title ?? "";
    this.#shown.set(tabId, { generation, url, title: title || before });
  }

  readonly #events: Record<string, readonly [weight: number, () => unknown]> = {
    open: [
      10,
      async () => {
        const guest = this.#random.chance(0.25);
        const url = this.#url(guest ? "secret" : "page");
        const profileId = this.#random.chance(0.7) ? this.#kept : this.#other;
        const opener = this.#random.chance(0.35) ? this.#some(this.#store.rows.keys()) : undefined;
        this.#browser.slow = this.#random.chance(0.35);
        const opened = openOnPhone(
          this.#host,
          guest
            ? { kind: "page", guest: true, url, computerId: this.#runnerId as never }
            : { kind: "page", profileId, url },
          opener ? { openerTabId: opener } : {},
        );
        if (!opened) return;
        const { tabId } = opened;
        if (guest) this.#guests.add(tabId);
        if (guest) this.#secrets.add(url);
        else if (profileId === this.#other) this.#ofOther.add(tabId);
        if (guest || this.#home.profiles.has(profileId)) this.#live.add(tabId);
        const store = this.#store;
        void opened.opened.then(
          () => this.#opened(tabId, 1, url),
          // A client opened since found the tab on the disk, and keeps it.
          () => store === this.#store && this.#end(tabId),
        );
        await turn();
        return `${tabId}${guest ? " as Guest" : ""}${this.#browser.slow ? ", slowly" : ""}`;
      },
    ],
    finishOpening: [
      7,
      async () => {
        const tabId = this.#some(this.#browser.opening.keys());
        if (!tabId) return;
        const works = this.#random.chance(0.7);
        const opening = this.#browser.opening.get(tabId)!;
        // One that was cancelled can look like one that failed, if its tab is open again by now.
        if (!works || opening.cancelled) this.#failed.add(tabId);
        opening.end(works);
        await turn();
        // A page that never came, of a tab nobody had heard of: a client replaced since knew nothing.
        const { records } = this.#store.deviceTabs!;
        if (!works && !records.has(tabId) && !this.#home.rows.has(tabId)) this.#end(tabId);
        return `${tabId} ${works ? "works" : "fails"}`;
      },
    ],
    show: [
      6,
      async () => {
        const { pages, opening } = this.#browser;
        const atRest = this.#own().filter((each) => each.profile && !pages.has(each.tabId));
        const again = atRest.filter((each) => this.#failed.has(each.tabId));
        const tab = this.#some(again.length && this.#random.chance(0.5) ? again : atRest);
        if (!tab || opening.has(tab.tabId)) return;
        this.#usedAgain(tab.tabId);
        const { tabId, generation = 1, url = "" } = tab;
        const ready = this.#browser.readyLocalProfileIds().has(tab.profile!.profileId);
        this.#browser.slow = this.#random.chance(0.35);
        reopenOnPhone(this.#host, tab);
        // With a Home, what the phone could not open is the Home's to open until it connects again.
        const left = this.#online && this.#failed.has(tabId);
        if (ready && !left && !opening.has(tabId)) return `${tabId}: does not open`;
        // Where an earlier run left the tab can still come from the disk.
        if (opening.has(tabId) && !this.#shown.has(tabId) && !this.#unread)
          this.#shown.set(tabId, { generation, url, title: tab.title });
        await turn();
        if (pages.has(tabId)) this.#opened(tabId, generation);
        return tabId;
      },
    ],
    go: [
      14,
      () => {
        const page = this.#some([...this.#browser.pages.values()].filter((p) => p.deviceOwned));
        if (!page || !this.#store.get(page.tabId)) return;
        const url = this.#url(page.profileId ? "page" : "secret");
        const title = this.#random.chance(0.8) ? this.#title() : "";
        if (!page.profileId) this.#secrets.add(url).add(title || url);
        this.#move(page.tabId, page.generation, url, title);
        return `${page.tabId} to ${url}`;
      },
    ],
    closeHere: [
      8,
      async () => {
        const tab = this.#some(this.#own());
        if (!tab) return;
        const closing = closeOnPhone(this.#host, tab.tabId);
        if (!closing) return;
        this.#closeHere(tab.tabId, tab.generation ?? 1);
        await closing;
        return tab.tabId;
      },
    ],
    pageEndsItself: [
      3,
      () => {
        const page = this.#some([...this.#browser.pages.values()].filter((p) => p.deviceOwned));
        if (!page) return;
        const { tabId, generation } = page;
        const pinned = this.#store.strip.pinned.includes(tabId);
        this.#running.delete(tabId);
        this.#browser.endItself(tabId);
        if (pinned) this.#failed.add(tabId);
        else this.#closeHere(tabId, generation);
        return `${tabId}${pinned ? ", a pin" : ""}`;
      },
    ],
    closeByCommand: [
      5,
      async () => {
        const tabId = this.#some([...this.#store.rows.keys()].filter(this.#home.isOpen));
        if (!tabId || !this.#online) return;
        const { generation } = this.#home.rows.get(tabId)!;
        const reply = Promise.withResolvers<void>();
        this.#reply = reply.promise;
        const closing = this.#host.closeTabs([tabId]);
        const land = async () => {
          reply.resolve();
          await closing;
          // Opened again and closed once more here since: the later one tells, once it is heard of.
          if (this.#replies.some((later) => later.tabId === tabId)) return;
          if (generation >= (this.#closed.get(tabId) ?? 0)) this.#closed.set(tabId, generation);
        };
        if (this.#random.chance(0.5)) {
          this.#replies.push({ tabId, land });
          return `${tabId}, with a slow reply`;
        }
        await land();
        this.#end(tabId);
        return tabId;
      },
    ],
    reply: [
      6,
      async () => {
        const reply = this.#some(this.#replies);
        if (!reply) return;
        this.#replies = this.#replies.filter((held) => held !== reply);
        await reply.land();
        return `lands ${reply.tabId}`;
      },
    ],
    reopenHere: [
      2,
      async () => {
        const row = this.#some([...this.#home.rows.values()].filter((each) => each.closed));
        if (!row || !this.#online) return;
        await this.#host.reopenTab(row.tabId);
        return row.tabId;
      },
    ],
    elsewhere: [
      9,
      () => {
        const action = this.#random.pick(["close", "reopen", "both", "mac", "group", "pin"]);
        if (action === "mac") {
          const tabId = newTabId();
          this.#home.add({
            tabId,
            url: this.#url("mac"),
            title: this.#title(),
            computer: this.#home.mac,
            profile: { profileId: "bpr_mac" as never, name: "Mac" },
          });
          this.#live.add(tabId);
          return `${action} ${tabId}`;
        }
        const rows = [...this.#home.rows.values()];
        const row = this.#some(rows.filter((each) => each.closed === (action === "reopen")));
        if (!row || (action === "both" && !row.profile)) return;
        const { tabId } = row;
        if (action === "group" || action === "pin") this.#home.arrange(tabId, action);
        if (action === "close" || action === "both") this.#endOnHome(tabId);
        if (action === "reopen" || action === "both") this.#reopenOnHome(tabId);
        return `${action} ${tabId}`;
      },
    ],
    letGo: [
      5,
      () => {
        const { layout, rows } = this.#home;
        const awake = pinnedTabIds(layout).filter((each) => rows.get(each)!.state !== "asleep");
        const tabId = this.#some(awake);
        if (!tabId || this.#browser.pages.get(tabId)?.deviceOwned) return;
        this.#home.letGo(tabId);
        this.#browser.endManaged(tabId);
        // A second page ended in it since it was closed here, so it is in use again: either is right.
        const { generation } = rows.get(tabId)!;
        for (const { closed, tab } of this.#known())
          if (closed && tab.tabId === tabId && tabReopenedSince(generation, tab.generation))
            this.#unsure.add(tabId);
        return `${tabId}, whose page ended elsewhere`;
      },
    ],
    agent: [
      5,
      async () => {
        const row = this.#some(this.#home.open().filter((tab) => tab.profile));
        if (!row || !this.#online || row.computer.computerId !== this.#home.phone.computerId)
          return;
        const { tabId } = row;
        const running = this.#browser.pages.get(tabId);
        if (running?.deviceOwned || this.#browser.opening.has(tabId)) return;
        // The Home ends the page of an earlier generation before it opens one of this.
        if (running?.generation !== row.generation) {
          this.#browser.endManaged(tabId);
          await turn();
          this.#met.set(tabId, this.#store.deviceTabs!.records.get(tabId)?.tab.generation);
        }
        const record = this.#store.deviceTabs!.records.get(tabId);
        this.#usedAgain(tabId);
        const [url, title] = [this.#url("agent"), clean(this.#title())];
        this.#home.move(tabId, url, title);
        this.#home.wake(tabId);
        this.#browser.runForAgent(row, url, title);
        const { generation = 1 } = row;
        // Of a page that came before the list with its tab's generation, the Home's row tells.
        const known = record?.closed === false && record.tab.generation === generation;
        if (!known || this.#met.get(tabId) !== generation) this.#shown.delete(tabId);
        else this.#shown.set(tabId, { generation, url, title });
        return `${tabId} to ${url}`;
      },
    ],
    agentEnds: [
      3,
      () => {
        const page = this.#some([...this.#browser.pages.values()].filter((p) => !p.deviceOwned));
        // Nothing tells where an agent took a tab from where the disk has it, once both are here.
        if (!page || this.#unread) return;
        this.#browser.endManaged(page.tabId);
        return page.tabId;
      },
    ],
    connection: [
      9,
      () => {
        if (this.#online) this.#disconnect();
        else this.#connect();
        return this.#online ? "back" : "lost";
      },
    ],
    send: [
      14,
      async () => {
        await vi.advanceTimersByTimeAsync(this.#random.chance(0.2) ? 1_100 : 100);
        const request = this.#some(this.#requests);
        if (!request) return;
        const fate = this.#random.pick(["heard", "lost", "answered", "answered"]);
        if (fate === "heard") this.#hear(request);
        else await this.#answer(request, fate === "answered");
        return fate;
      },
    ],
    late: [
      3,
      () => {
        const request = this.#some(this.#late);
        if (request) this.#hearLate(request);
        return request && "heard";
      },
    ],
    read: [
      12,
      () => {
        const kind = this.#random.pick(["rows", "layout", "profiles"] as const);
        if (!this.#online) return;
        const land = this.#reads.get(kind);
        if (!land) this.#read(kind);
        else {
          this.#reads.delete(kind);
          land();
        }
        return `${land ? "lands" : "asks"} ${kind}`;
      },
    ],
    disk: [
      7,
      () => {
        if (this.#unread === "later" && this.#random.chance(0.6)) this.#readDisk();
        else this.#save();
        return "used";
      },
    ],
    profileDeleted: [
      0.5,
      () => {
        if (!this.#home.profiles.has(this.#other)) return;
        this.#home.deleteProfile(this.#other);
        for (const tabId of this.#ofOther) this.#live.delete(tabId);
        return "Work";
      },
    ],
    profileErased: [
      1,
      () => {
        if (this.#home.profiles.has(this.#other) || !this.#online) return;
        this.#browser.eraseProfile(this.#other);
        return "Work";
      },
    ],
    updated: [
      1,
      () => {
        this.#disconnect();
        this.#home.epoch++;
        return "the Home";
      },
    ],
    restored: [
      1,
      () => {
        const back = this.#restore;
        this.#restore = this.#home.backup();
        if (!back || this.#online) return "saved a backup";
        back();
        this.#restore = null;
        this.#replies = [];
        for (const tabId of this.#browser.pages.keys()) this.#browser.endManaged(tabId);
        // The phone notices a Home it is attached to going back: its history is another one.
        this.#home.epoch++;
        this.#closed.clear();
        this.#left.clear();
        this.#recount(this.#known());
        return "the Home from a backup";
      },
    ],
    signedOut: [
      0.7,
      async () => {
        const [store, detach, requests] = [this.#store, this.#detach, this.#requests];
        this.#disk = null;
        store.clear();
        detach();
        // Whatever was still under way for this person lands after they are gone.
        for (const request of requests) await this.#answer(request, true);
        await turn();
        if (store.rows.size || store.deviceTabs!.records.size || store.deviceTabs!.saved())
          return "but tabs are left";
        this.#kill();
        this.#recount([]);
        this.#open(this.#random.chance(0.5), "read");
        return "and in again";
      },
    ],
    clientReplaced: [
      2,
      () => {
        this.#detach();
        this.#save();
        this.#closed.clear();
        this.#recount(this.#saved());
        // Of a tab that was not saved, a Guest's for one, its page is all there is to go by.
        const saved = new Set(this.#unread ? [] : this.#saved().map(({ tab }) => tab.tabId));
        for (const [tabId, was] of this.#shown)
          if (!saved.has(tabId))
            if (this.#browser.pages.has(tabId)) this.#shown.set(tabId, { ...was, title: "" });
            else this.#shown.delete(tabId);
        this.#open(this.#random.chance(0.5), this.#unread === "later" ? "later" : "read");
        return "under running pages";
      },
    ],
    killed: [
      5,
      () => {
        const back = this.#random.chance(0.35) ? this.#restore : null;
        if (back || this.#random.chance(0.4)) this.#save();
        this.#detach();
        this.#kill();
        if (back) {
          // Put back while the phone was away, and moved on since: the phone sees no break.
          back();
          this.#restore = null;
          this.#left.clear();
          this.#movedOn();
        }
        this.#recount(this.#saved());
        const disk = this.#random.pick(["read", "read", "later", "failed"] as const);
        const online = this.#random.chance(0.5);
        this.#open(online, disk);
        return `${back ? "with the Home restored, " : ""}disk ${disk}${online ? ", online" : ""}`;
      },
    ],
  };
  #opened(tabId: TabId, generation: number, url?: string) {
    if (!this.#browser.pages.has(tabId) || !this.#live.has(tabId)) return;
    if (url) this.#shown.set(tabId, { generation, url, title: "" });
    this.#running.set(tabId, { generation, loads: this.#browser.loads.get(tabId)! });
  }
  #kill() {
    this.#browser = new ModelBrowser(this.#runnerId, this.#home.profiles.keys());
    for (const held of [this.#closed, this.#shown, this.#running, this.#failed]) held.clear();
  }
  /** Others go on with a restored Home before this phone is back. */
  #movedOn() {
    const { layout } = this.#home;
    this.#home.layout = { ...layout, revision: layout.revision + this.#random.pick([0, 0, 3, 12]) };
    this.#overtaken();
  }

  async run() {
    const trace: string[] = [];
    const fail = (what: string) => {
      throw new Error(`${what}\n${trace.join("\n")}`);
    };
    const weights = Object.entries(this.#events).flatMap(([name, [weight]]) =>
      Array.from({ length: weight * 10 }, () => name),
    );
    this.#kill();
    if (this.#random.chance(0.5)) {
      for (const title of ["Before", "Earlier"]) {
        const profile = { profileId: this.#kept, name: "Saved" };
        const tabId = newTabId();
        const { phone: computer } = this.#home;
        this.#home.add({ tabId, title, url: this.#url("seed"), computer, profile });
        this.#live.add(tabId);
      }
      const { layout } = structuredClone({ layout: this.#home.layout });
      const at = layout.revision;
      const records = this.#home.open().map((tab) => ({ closed: false as const, tab, at }));
      const saved = { tabs: [], layout, records };
      const { computerId: deviceId } = this.#home.phone;
      this.#disk = { json: JSON.stringify(SavedTabsSchema.parse(saved)), epoch: 1, deviceId };
    }
    this.#open(this.#random.chance(0.5), this.#random.pick(["read", "later", "failed"]));
    try {
      for (let step = 0; step < steps; step++) {
        const name = this.#random.pick(weights);
        const did = await this.#events[name]![1]();
        if (did === undefined) continue;
        trace.push(`${step} ${name}: ${String(did)}`);
        const wrong = /does not open|tabs are left/u.test(String(did))
          ? String(did)
          : this.#check();
        if (wrong) fail(wrong);
      }
      await this.#rest();
      const wrong = this.#check() ?? this.#agrees() ?? (await this.#quiet());
      if (wrong) fail(`At rest ${wrong}`);
    } finally {
      this.#detach();
    }
  }
  /**
   * Connected, with everything read, answered and heard, and no agent at work: what overwrites the
   * address of an agent's page stands until that page moves on or ends.
   */
  async #rest() {
    if (this.#unread) this.#readDisk();
    if (!this.#online) this.#connect();
    for (const { end } of this.#browser.opening.values()) end(true);
    for (const tabId of this.#browser.pages.keys()) this.#browser.endManaged(tabId);
    if (!this.#home.profiles.has(this.#other)) this.#browser.eraseProfile(this.#other);
    for (let round = 0; round < 8; round++) {
      await vi.advanceTimersByTimeAsync(2_100);
      while (this.#requests.length) await this.#answer(this.#requests[0]!, true);
      if (round === 2) for (const request of this.#late) this.#hearLate(request);
      this.#land();
    }
    this.#save();
  }
  #land() {
    const kinds = ["rows", "layout", "profiles"] as const;
    for (const kind of this.#random.chance(0.5) ? kinds : kinds.toReversed()) {
      this.#read(kind);
      this.#reads.get(kind)!();
      this.#reads.delete(kind);
    }
  }
  #agrees() {
    const [here, there] = [this.#store.strip.ordered, this.#home.open()];
    if (here.join() !== there.map((tab) => tab.tabId).join())
      return `the phone lists ${here.join()} and the Home ${there.map((tab) => tab.tabId).join()}`;
    for (const row of there) {
      const tab = this.#store.get(row.tabId)!;
      if (tab.url !== row.url || clean(tab.title) !== clean(row.title))
        return `${row.tabId} is at ${tab.url} (${tab.title}) here, ${row.url} (${row.title}) there`;
      if ((tab.generation ?? 1) < row.generation!) return `${row.tabId} is of an older generation`;
    }
    for (const { tabId, deviceOwned } of this.#browser.pages.values())
      if (deviceOwned && !here.includes(tabId)) return `the page of ${tabId} runs on with no tab`;
    const sure = (tabId: TabId) => !this.#unsure.has(tabId);
    const lost = [...this.#live].filter((tabId) => sure(tabId) && !this.#home.isOpen(tabId));
    const back = there.flatMap(({ tabId }) =>
      sure(tabId) && !this.#live.has(tabId) ? [tabId] : [],
    );
    if (lost.length) return `these tabs are lost: ${lost.join()}`;
    return back.length ? `these tabs came back: ${back.join()}` : null;
  }
  /** Nothing more is said, and after a new connection only of the pages that run, and of each. */
  async #quiet() {
    this.#declared = [];
    await vi.advanceTimersByTimeAsync(35_000);
    if (this.#declared.length) return "the phone goes on sending";
    this.#disconnect();
    this.#connect();
    await vi.advanceTimersByTimeAsync(100);
    this.#land();
    for (let round = 0; round < 3; round++) {
      while (this.#requests.length) await this.#answer(this.#requests[0]!, true);
      await vi.advanceTimersByTimeAsync(100);
    }
    const again = this.#declared.flatMap(({ tabs }) => tabs.map((tab) => tab.tabId));
    const idle = again.filter(
      (tabId) =>
        !this.#browser.pages.get(tabId)?.deviceOwned &&
        this.#store.get(tabId)?.title === this.#home.rows.get(tabId)?.title,
    );
    if (idle.length) return `idle tabs are declared again: ${idle.join()}`;
    // The Home forgets what a page was doing when its phone goes away.
    const unsaid = [...this.#browser.pages.values()].filter(
      (page) => page.deviceOwned && !again.includes(page.tabId),
    );
    return unsaid.length
      ? `running pages are not told: ${unsaid.map((p) => p.tabId).join()}`
      : null;
  }
}

/** Lets everything run that waits for no clock and no answer. */
async function turn() {
  for (let count = 0; count < 8; count++) await Promise.resolve();
}

describe("a phone's tabs in any order of events", () => {
  it.each(Array.from({ length: shards }, (_, shard) => shard))(
    `holds every rule (part %i of ${shards}, ${runs} orders)`,
    async (shard) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const failed: string[] = [];
      for (let seed = start + shard; seed < start + runs; seed += shards)
        await new Order(seed).run().catch((error: Error) => {
          failed.push(`seed ${seed}: ${error.message}`);
        });
      const seeds = failed.map((each) => each.split("\n")[0]).join("\n");
      expect(failed, `${failed.length} orders fail:\n${seeds}\n\n${failed[0]}`).toEqual([]);
    },
    // oxlint-disable-next-line opensteer/no-unit-test-timeout -- It waits for nothing: hundreds of orders take a busy machine longer than the default.
    60_000,
  );
});
