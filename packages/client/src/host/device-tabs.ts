import {
  BrowserProfileIdSchema,
  DeviceIdSchema,
  PageOpenUrlSchema,
  RunnerIdSchema,
  TabIdSchema,
  TabLayoutSchema,
  TabSchema,
  tabLayoutIds,
  tabReopenedSince,
  withTabAfter,
  withoutTabs,
  type DeviceId,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import { z } from "zod";
import { sameTabFields, sameValue } from "./tab-store.js";

/*
 * The tabs of this phone, which it keeps itself so its browser works with no Home.
 *
 * The phone knows where each of its tabs is: the address and the title. The Home knows which tabs
 * exist, how often each was closed, opened again or let go of its page (its generation), and their
 * places. `settle` is where the two meet; `DeviceTabs` applies it whenever the Home's list or a
 * page here changes.
 */

/** One tab of this phone, kept as long as the tab exists and until the Home heard of its close. */
export type TabRecord = OpenRecord | ClosedRecord;
interface OpenRecord {
  readonly closed: false;
  readonly tab: Tab & { readonly generation: number };
  /** A revision of the Home's layout that listed it. Without one, the Home may not know the tab. */
  readonly at?: number | undefined;
  /** The tab it opened beside, for its place until the Home gives it one. */
  readonly afterTabId?: TabId | undefined;
}
/** All the Home needs to end it. Nothing of where the tab was outlives it, here or on the disk. */
interface ClosedRecord {
  readonly closed: true;
  readonly tab: { readonly tabId: TabId; readonly generation: number };
}

/** The tabs as the Home last sent them. A layout at revision 0 is not the Home's. */
export interface HomeTabs {
  readonly rows: ReadonlyMap<TabId, Tab>;
  readonly layout: TabLayout;
  readonly complete: boolean;
}

const noTabs: HomeTabs = {
  rows: new Map(),
  layout: { revision: 0, items: [] },
  complete: false,
};

const fromHome = (row: Tab, layout: TabLayout | undefined): TabRecord => ({
  closed: false,
  tab: { ...row, generation: row.generation ?? 1 },
  ...(layout ? { at: layout.revision } : {}),
});

/** What becomes of a tab of this phone, given what the Home says of it. Undefined ends it. */
export function settle(
  record: TabRecord,
  row: Tab | undefined,
  layout: TabLayout | undefined,
  listed: boolean,
): TabRecord | undefined {
  const { generation: since, tabId } = record.tab;
  const now = row?.generation ?? 1;
  // Let go of or opened again elsewhere: from then on it is where the Home has it. A close made
  // here is of a tab the Home let go of too, but not of one opened again.
  if (row && now > since && (!record.closed || tabReopenedSince(now, since)))
    return !layout || listed ? fromHome(row, layout) : undefined;
  if (record.closed)
    return now > since ? { closed: true, tab: { tabId, generation: now } } : record;
  const known =
    row && !sameValue(row.computer, record.tab.computer)
      ? { ...record, tab: { ...record.tab, computer: row.computer } }
      : record;
  if (!layout) return known;
  if (listed) return known.at === layout.revision ? known : { ...known, at: layout.revision };
  // The Home had it, and a list at least as new does not: it was closed elsewhere.
  return known.at !== undefined && known.at <= layout.revision ? undefined : known;
}

/** This phone's tabs, and the Home's list of the others as it is saved with them. */
export class DeviceTabs {
  readonly records = new Map<TabId, TabRecord>();
  deviceId: DeviceId | null = null;
  runnerId: string | null = null;
  #home = noTabs;
  /** Other devices' tabs and the order of all, from the last time the Home's rows and layout agreed. */
  #list: Pick<HomeTabs, "rows" | "layout"> | undefined;
  /** Ended before the disk was read, which may still have them open. Null once it was. */
  #endedUnread: Set<TabId> | null = new Set();
  /** The Home's rows of the history before this one: what was then only heard, not done here. */
  #before = noTabs.rows;
  /** Whether there ever was anything to save. An emptied list is saved too. */
  #used = false;
  #changed = false;
  readonly #ended: TabId[] = [];
  readonly #listeners = new Set<(ended: readonly TabId[]) => void>();

  get home(): HomeTabs {
    return this.#home;
  }
  /** Whether there is a list to show, even an empty one. */
  get hasList(): boolean {
    return this.#list !== undefined;
  }
  get changed(): boolean {
    return this.#changed;
  }
  isOpen = (tabId: TabId) => this.records.get(tabId)?.closed === false;
  owns = ({ computer: { computerId } }: Tab) =>
    computerId === this.deviceId || computerId === this.runnerId;

  /**
   * Told once the list shows a change: to a tab of this phone, to what the Home has of one, or in
   * whether the Home's list is whole. `ended` names the tabs, or their earlier generations, that
   * are no more.
   */
  subscribe(listener: (ended: readonly TabId[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  published(): void {
    if (!this.#changed) return;
    this.#changed = false;
    const ended = this.#ended.splice(0);
    for (const listener of this.#listeners) listener(ended);
  }
  #put(record: TabRecord) {
    this.records.set(record.tab.tabId, record);
    this.#used = this.#changed = true;
  }
  #end(tabId: TabId) {
    this.records.delete(tabId);
    this.#endedUnread?.add(tabId);
    this.#ended.push(tabId);
    this.#changed = true;
  }

  /**
   * Where a page here is now. False when it is of a tab that was closed here, or opened again
   * elsewhere since: that page says nothing about the tab.
   */
  note(
    tab: Tab,
    page: {
      readonly url: string | undefined;
      readonly title: string;
      readonly generation: number;
      readonly afterTabId?: TabId | undefined;
    },
  ): boolean {
    const held = this.records.get(tab.tabId);
    const { generation, afterTabId } = page;
    if (held && held.tab.generation > generation) return false;
    if (held?.closed && held.tab.generation === generation) return false;
    const same = held?.closed === false && held.tab.generation === generation ? held : undefined;
    const was = same?.tab ?? tab;
    // A page can go where no tab opens, and has no title at first. The tab keeps its last ones.
    const url = PageOpenUrlSchema.safeParse(page.url).data ?? openableUrl(was.url);
    const title = (page.title || was.title).slice(0, 1024);
    if (same && was.url === url && was.title === title) return true;
    this.#put({
      ...(same ?? (afterTabId ? { afterTabId } : {})),
      closed: false,
      tab: { ...was, url, title, generation },
    });
    return true;
  }

  close({ tabId, generation = 1 }: Pick<Tab, "tabId" | "generation">): void {
    const held = this.records.get(tabId);
    if (!held?.closed)
      this.#put({ closed: true, tab: { tabId, generation: held?.tab.generation ?? generation } });
  }

  /**
   * The Home closed these at this device's command. A close made here since is still to be told,
   * and a list no older than this answer has settled the tabs it knew: `newer` than the list.
   */
  closedByHome(tabIds: readonly TabId[], newer: boolean): void {
    for (const tabId of tabIds) {
      const record = this.records.get(tabId);
      if (!record?.closed && (newer || record?.at === undefined)) this.#end(tabId);
    }
  }

  /** The Home's answer to what it was told of these tabs, each as of the generation it had. */
  answered(
    told: {
      readonly tabs: readonly { tabId: TabId; generation?: number | undefined }[];
      readonly closedTabs: readonly { tabId: TabId; generation: number }[];
    },
    answer: { readonly layout: TabLayout; readonly closeTabIds: readonly TabId[] },
  ): void {
    const refused = new Set(answer.closeTabIds);
    const { revision: at } = answer.layout;
    for (const { tabId, generation } of told.closedTabs) {
      const record = this.records.get(tabId);
      if (record?.closed && record.tab.generation === generation) this.#end(tabId);
    }
    for (const { tabId, generation = 1 } of told.tabs) {
      const record = this.records.get(tabId);
      if (record?.tab.generation !== generation) continue;
      if (refused.has(tabId)) this.#end(tabId);
      else if (!record.closed && record.at !== at) this.#put({ ...record, at });
    }
  }

  /** Takes in the Home's list: which of this phone's tabs exist, and what to save of the others. */
  #hear(home: HomeTabs) {
    const layout = home.layout.revision > 0 ? home.layout : undefined;
    const listed = new Set(tabLayoutIds(home.layout));
    const before = this.#home;
    this.#home = home;
    if (before.complete !== home.complete) this.#changed = true;
    for (const [tabId, record] of this.records) {
      const row = home.rows.get(tabId);
      if (row !== before.rows.get(tabId)) this.#changed = true;
      const next = settle(record, row, layout, listed.has(tabId));
      if (next === record) continue;
      if (!next || (!next.closed && next.tab.generation > record.tab.generation)) this.#end(tabId);
      if (next) this.records.set(tabId, next);
    }
    // A tab of this phone that an agent or another device opened, or that an earlier run did.
    if (layout)
      for (const [tabId, row] of home.rows)
        if (row.profile && !this.records.has(tabId) && listed.has(tabId) && this.owns(row))
          this.#put(fromHome(row, layout));
    if (
      layout &&
      home.complete &&
      listed.size === home.rows.size &&
      [...listed].every((tabId) => home.rows.has(tabId))
    )
      this.#list = {
        rows: new Map([...home.rows].filter(([tabId]) => !this.records.has(tabId))),
        layout,
      };
  }

  /** Lays this phone's tabs over the Home's list. `shown` are the rows drawn until now. */
  overlay(home: HomeTabs, shown: ReadonlyMap<TabId, Tab>): Pick<HomeTabs, "rows" | "layout"> {
    this.#hear(home);
    const listed = new Set(tabLayoutIds(home.layout));
    const records = [...this.records.values()];
    const closed = records.flatMap((record) => (record.closed ? [record.tab.tabId] : []));
    const open = records.flatMap((record) => (record.closed ? [] : [record]));
    const unplaced = open.filter(({ tab }) => !listed.has(tab.tabId));
    const left = closed.length ? without(home.layout.items, new Set(closed)) : home.layout.items;
    let items = unplaced.length ? [...left] : left;
    for (const { tab, afterTabId } of unplaced)
      if (afterTabId) items = withTabAfter(items, tab.tabId, afterTabId);
      else items.push({ kind: "tab", tabId: tab.tabId });

    const rows = new Map(home.rows);
    for (const tabId of closed) rows.delete(tabId);
    // One with no record, as a Guest's whose page does not run, is where the Home has it.
    const unkept = [...home.rows.values()].filter(
      (row) => row.kind === "page" && this.owns(row) && !this.records.has(row.tabId),
    );
    let groups: Map<TabId, Tab["groupId"]> | undefined;
    for (const tab of [...open.map((record) => record.tab), ...unkept]) {
      const { tabId } = tab;
      const row = home.rows.get(tabId);
      const placed = row ?? { ...tab, groupId: (groups ??= groupsOf(items)).get(tabId) ?? null };
      const next = asHere(placed, tab);
      if (next === row) continue;
      const was = shown.get(tabId);
      rows.set(tabId, was && sameTabFields(was, next) ? was : next);
    }
    const same = items === home.layout.items;
    return { rows, layout: same ? home.layout : { revision: home.layout.revision, items } };
  }

  /** Takes in what an earlier run saved. Newer is what was done here since, not the Home's row. */
  restore(saved: SavedTabs, deviceId: DeviceId | null = null): void {
    for (const record of saved.records) {
      const { tabId, generation } = record.tab;
      const held = this.records.get(tabId);
      const onlyHeard =
        held?.closed === false &&
        held.tab.generation <= generation &&
        [this.#home.rows.get(tabId), this.#before.get(tabId)].some(
          (row) => row && row.url === held.tab.url && row.title === held.tab.title,
        );
      if (held ? !onlyHeard : this.#endedUnread?.has(tabId)) continue;
      this.records.set(tabId, record);
      if (record.closed) this.#ended.push(tabId);
    }
    this.#endedUnread = null;
    this.deviceId ??= deviceId;
    this.#list ??= {
      rows: new Map(saved.tabs.map((tab) => [tab.tabId, tab])),
      layout: saved.layout,
    };
    this.#used = this.#changed = true;
  }

  /** Null while there is nothing to keep. A Guest's open tab is never kept: `savedFields`. */
  saved(): SavedTabs | null {
    if (!this.#list && !this.#used) return null;
    const { rows, layout } = this.#list ?? noTabs;
    const records = [...this.records.values()].flatMap((record) => savedRecord(record) ?? []);
    const tabs = [...rows.values()].flatMap((tab) =>
      this.records.has(tab.tabId) ? [] : (savedTab(tab) ?? []),
    );
    const open = records.flatMap((record) => (record.closed ? [] : [record.tab]));
    const kept = new Set([...tabs, ...open].map(({ tabId }) => tabId));
    const gone = new Set(tabLayoutIds(layout).filter((tabId) => !kept.has(tabId)));
    return {
      tabs,
      layout: { revision: layout.revision, items: without(layout.items, gone) },
      records: records.map((record) => {
        if (record.closed || !record.afterTabId || kept.has(record.afterTabId)) return record;
        const { afterTabId: _gone, ...placeless } = record;
        return placeless;
      }),
    };
  }

  /**
   * The Home began another history, after an update or a restore. Its list and every `at` belonged
   * to the one before. The tabs are still this person's, and each is told to the Home again.
   */
  forgetHome(): void {
    for (const [tabId, record] of this.records) this.records.set(tabId, unheard(record));
    this.#before = this.#home.rows;
    this.#home = noTabs;
    this.#list = undefined;
    this.#changed = true;
  }

  /** Nothing of one person is there for the next. */
  clear(): void {
    for (const tabId of this.records.keys()) this.#end(tabId);
    this.#endedUnread = new Set();
    this.#used = false;
    this.deviceId = null;
    this.#home = noTabs;
    this.forgetHome();
  }
}

/** A tab of this phone as the Home has it, with what the phone knows better. */
function asHere(row: Tab, { url, title, generation = 1 }: Tab): Tab {
  const away = row.state === "unavailable";
  const same = row.url === url && row.title === title && (row.generation ?? 1) === generation;
  if (same && !away) return row;
  // The Home may not reach this phone just now. On the phone its own tab is never out of reach.
  const { unavailableCode: _code, unavailableReason: _reason, ...reached } = row;
  return {
    ...reached,
    state: away ? "open" : row.state,
    url,
    title,
    generation,
    // The Home's picture is of the address the Home has.
    ...(row.url === url ? {} : { preview: null }),
  };
}

const without = (items: TabLayout["items"], tabIds: ReadonlySet<TabId>) =>
  withoutTabs(items, tabIds).filter((item) => item.kind === "tab" || item.group.tabIds.length);

const groupsOf = (items: TabLayout["items"]) =>
  new Map(
    items.flatMap((item) =>
      item.kind === "group"
        ? item.group.tabIds.map((tabId) => [tabId, item.group.groupId] as const)
        : [],
    ),
  );

/** Whether the Home knows it is open again, now that it began another history. */
function unheard(record: TabRecord): TabRecord {
  if (record.closed) return record;
  const { at: _at, ...rest } = record;
  return rest;
}
/** What is left once the Home began another history: `DeviceTabs.forgetHome`. */
export const withoutHome = <Saved extends SavedTabs>(saved: Saved): Saved => ({
  ...saved,
  tabs: [],
  layout: noTabs.layout,
  records: saved.records.map(unheard),
});

/** A page can go where no tab opens: it is then listed as a blank one. */
export function openableUrl(url: string | undefined): string {
  return PageOpenUrlSchema.safeParse(url).data ?? "about:blank";
}

// One list of fields for both directions: what a page was doing is dropped on the way to the disk,
// and refused on the way back. A Guest's page has a null profile, which this has no room for.
const savedFields = z
  .object(TabSchema.shape)
  .pick({
    tabId: true,
    kind: true,
    computer: true,
    groupId: true,
    openedBy: true,
    appName: true,
    bundleId: true,
    pluginId: true,
    title: true,
    generation: true,
    createdAt: true,
    updatedAt: true,
  })
  .extend({
    state: z.literal("open"),
    usedBy: z.array(z.never()).max(0),
    profile: TabSchema.shape.profile.unwrap().unwrap().optional(),
    url: PageOpenUrlSchema.optional(),
  })
  .refine((tab) => TabSchema.safeParse(tab).success);
const SavedTabSchema: z.ZodType<Tab> = savedFields.strict();
const savedTab = once(
  (tab: Tab) =>
    savedFields.safeParse({
      ...tab,
      state: "open",
      usedBy: [],
      title: tab.title.slice(0, 1024),
      ...(tab.kind === "page" ? { url: openableUrl(tab.url) } : {}),
    }).data,
);

/** A row never changes in place, so what is saved of it is worked out once, not at each save. */
function once<Row extends object, Saved>(save: (row: Row) => Saved): (row: Row) => Saved {
  const saved = new WeakMap<Row, { readonly value: Saved }>();
  return (row) => {
    let held = saved.get(row);
    if (!held) saved.set(row, (held = { value: save(row) }));
    return held.value;
  };
}

const generation = z.number().int().positive();
const SavedRecordSchema = z.discriminatedUnion("closed", [
  z.strictObject({
    closed: z.literal(false),
    tab: savedFields.strict().safeExtend({
      kind: z.literal("page"),
      profile: savedFields.shape.profile.unwrap(),
      url: PageOpenUrlSchema,
      generation,
    }),
    at: z.number().int().nonnegative().optional(),
    afterTabId: TabIdSchema.optional(),
  }),
  z.strictObject({
    closed: z.literal(true),
    tab: z.strictObject({ tabId: TabIdSchema, generation }),
  }),
]);
const savedRecord = once(
  (record: TabRecord) =>
    SavedRecordSchema.safeParse(record.closed ? record : { ...record, tab: savedTab(record.tab) })
      .data,
);
export const SavedTabsSchema = z.strictObject({
  tabs: z.array(SavedTabSchema),
  layout: TabLayoutSchema,
  records: z.array(SavedRecordSchema),
});
export type SavedTabs = z.infer<typeof SavedTabsSchema>;
export const SavedDeviceTabsSchema = SavedTabsSchema.extend({
  deviceId: DeviceIdSchema.nullable(),
  profiles: z.array(
    z.strictObject({ id: BrowserProfileIdSchema, name: z.string(), homeRunnerId: RunnerIdSchema }),
  ),
});
export type SavedDeviceTabs = z.infer<typeof SavedDeviceTabsSchema>;
