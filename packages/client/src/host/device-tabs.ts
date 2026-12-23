import {
  BrowserProfileIdSchema,
  DeviceIdSchema,
  PageOpenUrlSchema,
  RunnerIdSchema,
  TabIdSchema,
  TabLayoutSchema,
  TabSchema,
  tabGroupOf,
  tabLayoutIds,
  withTabAfter,
  withoutTabs,
  type DeviceId,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import { z } from "zod";
import { sameTabFields, type LocalTabPatch } from "./tab-store.js";

const emptyLayout: TabLayout = { revision: 0, items: [] };

/** A page can go where no tab opens: it is then listed as a blank one. */
export function openableUrl(url: string | undefined): string {
  return PageOpenUrlSchema.safeParse(url).data ?? "about:blank";
}

// One allowlist for both directions. Strip live fields on write, refuse them on read.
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

export const SavedTabSchema: z.ZodType<Tab> = savedFields.strict();
export function savedTab(tab: Tab) {
  return savedFields.safeParse({
    ...tab,
    state: "open",
    usedBy: [],
    title: tab.title.slice(0, 1024),
    ...(tab.kind === "page" ? { url: openableUrl(tab.url) } : {}),
  }).data;
}

/** A persisted phone tab record. Guest pages have no profile and cannot parse here. */
export const SavedRecordSchema = z.strictObject({
  tab: savedFields.strict().safeExtend({
    kind: z.literal("page"),
    profile: savedFields.shape.profile.unwrap(),
    url: PageOpenUrlSchema,
    generation: z.number().int().positive(),
  }),
  closed: z.boolean(),
  at: z.number().int().nonnegative().optional(),
  afterTabId: TabIdSchema.optional(),
});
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

/** One lasting record per tab of this phone, kept as long as the tab exists. */
export interface DeviceTabRecord {
  readonly tab: Tab & { generation: number; profile: NonNullable<Tab["profile"]> | null };
  readonly closed: boolean;
  /** The Home layout revision at which the Home was last known to have this state. */
  readonly at?: number | undefined;
  readonly afterTabId?: TabId | undefined;
}

type OwnDevice = { readonly deviceId?: DeviceId | null; readonly runnerId?: string | null };
type SentRecord = { readonly tabId: TabId; readonly generation: number; readonly closed: boolean };
type RecordTab = DeviceTabRecord["tab"];

const layoutHas = (layout: TabLayout, tabId: TabId) => tabLayoutIds(layout).includes(tabId);
const matchesLayout = (rows: ReadonlyMap<TabId, Tab>, layout: TabLayout) => {
  const ids = tabLayoutIds(layout);
  return ids.length === rows.size && ids.every((id) => rows.has(id));
};
const asRecordTab = (tab: Tab, generation = tab.generation ?? 1): RecordTab => ({
  ...tab,
  generation,
  profile: tab.profile ?? null,
});

function sameDevice(record: DeviceTabRecord, homeRow: Tab, own?: OwnDevice): boolean {
  if (homeRow.kind !== "page") return false;
  const id = homeRow.computer.computerId;
  if (id === record.tab.computer.computerId) return true;
  if (own?.deviceId) return id === own.deviceId || id === own.runnerId;
  return !!own?.runnerId && record.tab.computer.computerId === own.runnerId;
}

function isOwnSaved(tab: Tab, own: OwnDevice): boolean {
  if (tab.kind !== "page" || !tab.profile) return false;
  const id = tab.computer.computerId;
  return (
    (own.deviceId != null && id === own.deviceId) || (own.runnerId != null && id === own.runnerId)
  );
}

/** Pure existence judgment for one phone tab record against Home's row and layout. */
export function settle(
  record: DeviceTabRecord,
  homeRow: Tab | undefined,
  homeLayout: TabLayout | undefined,
  own?: OwnDevice,
  inLayout = homeLayout !== undefined && layoutHas(homeLayout, record.tab.tabId),
): DeviceTabRecord | undefined {
  if (homeRow && !sameDevice(record, homeRow, own)) return undefined;
  if (homeRow && (homeRow.generation ?? 1) > record.tab.generation) {
    if (homeLayout && !inLayout) return undefined;
    return { tab: asRecordTab(homeRow), closed: false, at: homeLayout ? homeLayout.revision : 0 };
  }
  const updated =
    homeRow &&
    (homeRow.computer.computerId !== record.tab.computer.computerId ||
      homeRow.computer.name !== record.tab.computer.name)
      ? { ...record, tab: { ...record.tab, computer: homeRow.computer } }
      : record;
  if (!homeLayout) return updated;
  if (updated.at === undefined)
    return !updated.closed && inLayout ? { ...updated, at: homeLayout.revision } : updated;
  if (homeLayout.revision < updated.at) return updated;
  if (!inLayout) return undefined;
  if (updated.closed) return { ...updated, closed: false, at: homeLayout.revision };
  return homeLayout.revision > updated.at ? { ...updated, at: homeLayout.revision } : updated;
}

/** This phone's own tab records and last consistent Home list, overlaid once at `#publish`. */
export class DeviceTabs {
  readonly records = new Map<TabId, DeviceTabRecord>();
  readonly #listeners = new Set<(home?: boolean) => void>();
  readonly #closeSettled = new Set<(tabId: TabId) => void>();
  /** Tabs closed by command before delayed disk restore; see `recordClosed`. */
  #closedBeforeRestore: Map<TabId, number> | null = new Map();
  #homeList?: { readonly rows: ReadonlyMap<TabId, Tab>; readonly layout: TabLayout } | undefined;
  #livePatches?: Map<TabId, LocalTabPatch>;
  #complete?: () => boolean;
  #publish?: () => void;
  #restoreHome?: (tabs: readonly Tab[], layout: TabLayout) => void;
  homeRows?: ReadonlyMap<TabId, Tab> | undefined;
  homeLayout?: TabLayout | undefined;
  deviceId: DeviceId | null = null;
  runnerId: string | null = null;

  get hasHomeList() {
    return this.#homeList !== undefined;
  }
  hasOpen(tabId: TabId) {
    const rec = this.records.get(tabId);
    return rec !== undefined && !rec.closed;
  }
  subscribe(fn: (home?: boolean) => void) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }
  onCloseSettled(fn: (tabId: TabId) => void) {
    this.#closeSettled.add(fn);
    return () => this.#closeSettled.delete(fn);
  }
  bindStore(
    livePatches: Map<TabId, LocalTabPatch>,
    complete: () => boolean,
    publish: () => void,
    restoreHome: (tabs: readonly Tab[], layout: TabLayout) => void,
  ) {
    this.#livePatches = livePatches;
    this.#complete = complete;
    this.#publish = publish;
    this.#restoreHome = restoreHome;
  }
  #notify(home?: boolean) {
    for (const fn of this.#listeners) fn(home);
  }
  #changed() {
    this.#publish?.();
    this.#notify();
  }
  #bumpAt(tabId: TabId, rec: DeviceTabRecord, rev: number): boolean {
    const at = Math.max(rec.at ?? 0, rev);
    if (rec.at === at) return false;
    this.records.set(tabId, { ...rec, at });
    return true;
  }

  open(tab: Tab, afterTabId?: TabId): void {
    this.records.set(tab.tabId, {
      tab: asRecordTab({ ...tab, url: openableUrl(tab.url), title: tab.title.slice(0, 1024) }, 1),
      closed: false,
      ...(afterTabId ? { afterTabId } : {}),
    });
    this.#changed();
  }

  note(
    tabId: TabId,
    url: string,
    name: string,
    base: Tab,
    generation = base.generation ?? 1,
    homeLayout?: TabLayout,
    knownToHome = false,
  ): boolean {
    const prev = this.records.get(tabId);
    if (
      prev &&
      (prev.tab.generation > generation || (prev.closed && prev.tab.generation === generation))
    )
      return false;
    const nextUrl = PageOpenUrlSchema.safeParse(url).data ?? prev?.tab.url ?? openableUrl(base.url);
    const title = name.slice(0, 1024);
    const sameGen = prev?.tab.generation === generation;
    if (sameGen && !prev.closed && prev.tab.url === nextUrl && prev.tab.title === title)
      return false;
    const ref = homeLayout ?? this.#homeList?.layout;
    const at = sameGen
      ? prev.at
      : ref && layoutHas(ref, tabId)
        ? ref.revision
        : knownToHome
          ? 0
          : undefined;
    this.records.set(tabId, {
      tab: asRecordTab({ ...(sameGen ? prev.tab : base), url: nextUrl, title }, generation),
      closed: false,
      ...(at !== undefined ? { at } : {}),
      ...(sameGen && prev.afterTabId ? { afterTabId: prev.afterTabId } : {}),
    });
    this.#changed();
    return true;
  }

  close(tabId: TabId, row: Tab): void {
    this.#livePatches?.delete(tabId);
    this.records.set(tabId, {
      tab: asRecordTab(this.records.get(tabId)?.tab ?? row),
      closed: true,
    });
    this.#changed();
  }

  discard(tabId: TabId): boolean {
    if (!this.records.has(tabId) || this.records.get(tabId)!.at !== undefined) return false;
    this.records.delete(tabId);
    this.#livePatches?.delete(tabId);
    this.#changed();
    return true;
  }

  recordAnswer(
    sent: readonly SentRecord[],
    layout: TabLayout,
    closeTabIds: readonly TabId[],
  ): void {
    const rejected = closeTabIds.length ? new Set(closeTabIds) : null;
    const settledClosed: TabId[] = [];
    let changed = false;
    for (const item of sent) {
      const rec = this.records.get(item.tabId);
      if (!rec || rec.tab.generation !== item.generation) continue;
      if (rejected?.has(item.tabId)) {
        this.records.delete(item.tabId);
        this.#livePatches?.delete(item.tabId);
        if (rec.closed) settledClosed.push(item.tabId);
        changed = true;
      } else if (rec.closed === item.closed && this.#bumpAt(item.tabId, rec, layout.revision)) {
        changed = true;
      }
    }
    for (const tabId of settledClosed) for (const fn of this.#closeSettled) fn(tabId);
    if (changed) this.#notify();
  }

  // `tab.close` proves Home had and ended each id at `layout.revision`, even when `at` was still unset.
  recordClosed(tabIds: readonly TabId[], layout: TabLayout): void {
    let changed = false;
    for (const id of tabIds) {
      const rec = this.records.get(id);
      if (rec) changed = this.#bumpAt(id, rec, layout.revision) || changed;
      this.#closedBeforeRestore?.set(
        id,
        Math.max(this.#closedBeforeRestore.get(id) ?? 0, layout.revision),
      );
    }
    if (changed) this.#notify();
  }

  restore({ tabs, layout, records }: SavedTabs): void {
    const closedBefore = this.#closedBeforeRestore;
    this.#closedBeforeRestore = null;
    for (const entry of records) {
      const { tabId } = entry.tab;
      if (this.records.has(tabId)) continue;
      const closedAt = closedBefore?.get(tabId);
      const at = closedAt !== undefined ? Math.max(entry.at ?? 0, closedAt) : entry.at;
      this.records.set(tabId, at !== undefined ? { ...entry, at } : entry);
    }
    this.#homeList ??= { rows: new Map(tabs.map((tab) => [tab.tabId, tab])), layout };
    this.#restoreHome?.(tabs, layout);
    this.#notify();
  }

  saved(): SavedTabs | null {
    if (!this.#homeList && !this.records.size) return null;
    const { rows, layout } = this.#homeList ?? { rows: new Map<TabId, Tab>(), layout: emptyLayout };
    const entries = [...this.records.values()].flatMap((r) => {
      const clean = savedTab(r.tab);
      return clean ? [{ ...r, tab: clean }] : [];
    });
    const recordIds = new Set(entries.map((r) => r.tab.tabId));
    const tabs = [...rows.values()].flatMap((tab) =>
      recordIds.has(tab.tabId) ? [] : (savedTab(tab) ?? []),
    );
    const kept = new Set([...tabs.map((t) => t.tabId), ...recordIds]);
    const left = new Set(tabLayoutIds(layout).filter((id) => !kept.has(id)));
    return {
      tabs,
      layout: {
        revision: layout.revision,
        items: withoutTabs(layout.items, left).filter(
          (i) => i.kind === "tab" || i.group.tabIds.length,
        ),
      },
      records: entries.flatMap(
        ({ tab, closed, at, afterTabId }) =>
          SavedRecordSchema.safeParse({
            tab,
            closed,
            ...(at !== undefined ? { at } : {}),
            ...(afterTabId && kept.has(afterTabId) ? { afterTabId } : {}),
          }).data ?? [],
      ),
    };
  }

  clear(): void {
    this.records.clear();
    this.#closedBeforeRestore = new Map();
    this.#homeList = undefined;
    this.homeRows = undefined;
    this.homeLayout = undefined;
    this.deviceId = null;
  }

  overlay(
    rows: ReadonlyMap<TabId, Tab>,
    layout: TabLayout,
    homeRows: ReadonlyMap<TabId, Tab>,
    homeLayout: TabLayout | undefined,
    previous: ReadonlyMap<TabId, Tab>,
    localClosed?: ReadonlyMap<TabId, number>,
  ): { rows: ReadonlyMap<TabId, Tab>; layout: TabLayout } {
    const firstHomeLayout = this.homeLayout === undefined && homeLayout !== undefined;
    const prevHomeRows = this.homeRows;
    this.homeRows = homeRows;
    this.homeLayout = homeLayout;
    const own: OwnDevice = { deviceId: this.deviceId, runnerId: this.runnerId };
    const homeIds = homeLayout ? new Set(tabLayoutIds(homeLayout)) : undefined;
    const settledClosed: TabId[] = [];
    let homeRowArrived = false;
    for (const [tabId, rec] of this.records) {
      const homeRow = homeRows.get(tabId);
      const inLayout = homeIds !== undefined && homeIds.has(tabId);
      const next = settle(rec, homeRow, homeLayout, own, inLayout);
      if (!next) {
        this.records.delete(tabId);
        this.#livePatches?.delete(tabId);
        if (rec.closed) settledClosed.push(tabId);
      } else {
        if (next !== rec) {
          this.records.set(tabId, next);
          if (next.tab.generation > rec.tab.generation) this.#livePatches?.delete(tabId);
        }
        if (!next.closed && homeRow && homeRow !== prevHomeRows?.get(tabId)) homeRowArrived = true;
      }
    }
    for (const [tabId, homeRow] of homeRows) {
      if (
        !this.records.has(tabId) &&
        isOwnSaved(homeRow, own) &&
        (!homeIds || homeIds.has(tabId))
      ) {
        this.records.set(tabId, {
          tab: asRecordTab(homeRow),
          closed: false,
          at: homeLayout ? homeLayout.revision : 0,
        });
      }
    }
    if (this.#complete?.() && homeLayout && matchesLayout(homeRows, homeLayout)) {
      const others = new Map<TabId, Tab>();
      for (const [id, tab] of homeRows) if (!this.records.has(id)) others.set(id, tab);
      this.#homeList = { rows: others, layout: homeLayout };
    }
    for (const tabId of settledClosed) for (const fn of this.#closeSettled) fn(tabId);
    if (firstHomeLayout && this.records.size) this.#notify();
    else if (homeRowArrived) this.#notify(true);
    if (!this.records.size) return { rows, layout };

    const closedIds = new Set<TabId>();
    const open: DeviceTabRecord[] = [];
    for (const rec of this.records.values())
      if (rec.closed) closedIds.add(rec.tab.tabId);
      else if (!localClosed?.has(rec.tab.tabId)) open.push(rec);

    const projected = new Map(rows);
    for (const id of closedIds) projected.delete(id);

    let items = closedIds.size
      ? withoutTabs(layout.items, closedIds).filter(
          (i) => i.kind === "tab" || i.group.tabIds.length,
        )
      : layout.items;
    const inItems = new Set(tabLayoutIds({ items }));
    const groups = new Map<TabId, Tab["groupId"]>();
    let appended: TabLayout["items"][number][] | null = null;
    for (const rec of open) {
      const { tabId } = rec.tab;
      if (inItems.has(tabId)) continue;
      if (rec.afterTabId) {
        if (appended) {
          items = appended;
          appended = null;
        }
        items = withTabAfter(items, tabId, rec.afterTabId);
        groups.set(tabId, tabGroupOf({ items }, tabId));
      } else {
        appended ??= [...items];
        appended.push({ kind: "tab", tabId });
        groups.set(tabId, null);
      }
      inItems.add(tabId);
    }
    if (appended) items = appended;

    for (const rec of open) {
      const { tabId } = rec.tab;
      const base = projected.get(tabId);
      const live = this.#livePatches?.get(tabId);
      const row = base ?? rec.tab;
      const groupId = groups.get(tabId) ?? (base ? base.groupId : tabGroupOf({ items }, tabId));
      const next: Tab = {
        ...row,
        ...(groupId === row.groupId ? {} : { groupId }),
        ...live,
        url: rec.tab.url,
        title: rec.tab.title,
        generation: Math.max(base?.generation ?? 1, rec.tab.generation),
        ...(base && base.url !== rec.tab.url && live?.preview === undefined
          ? { preview: null }
          : {}),
      };
      const prev = previous.get(tabId);
      projected.set(tabId, prev && sameTabFields(prev, next) ? prev : next);
    }
    return {
      rows: projected,
      layout: items === layout.items ? layout : { revision: layout.revision, items },
    };
  }
}
