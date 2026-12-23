import {
  BrowserProfileIdSchema,
  DeviceIdSchema,
  PageOpenUrlSchema,
  RunnerIdSchema,
  TabIdSchema,
  TabLayoutSchema,
  TabSchema,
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
export const savedTab = (tab: Tab) =>
  savedFields.safeParse({
    ...tab,
    state: "open",
    usedBy: [],
    title: tab.title.slice(0, 1024),
    ...(tab.kind === "page" ? { url: openableUrl(tab.url) } : {}),
  }).data;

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

const dropTabs = (items: TabLayout["items"], drop: ReadonlySet<TabId>) =>
  withoutTabs(items, drop).filter((i) => i.kind === "tab" || i.group.tabIds.length);
const asRecordTab = (tab: Tab, generation = tab.generation ?? 1): DeviceTabRecord["tab"] => ({
  ...tab,
  generation,
  profile: tab.profile ?? null,
});
const sameDevice = (rec: DeviceTabRecord, row: Tab, own?: OwnDevice) =>
  row.kind === "page" &&
  (row.computer.computerId === rec.tab.computer.computerId ||
    (own?.deviceId
      ? row.computer.computerId === own.deviceId || row.computer.computerId === own.runnerId
      : !!own?.runnerId && rec.tab.computer.computerId === own.runnerId));
const isOwnSaved = (tab: Tab, own: OwnDevice) =>
  tab.kind === "page" &&
  tab.profile !== null &&
  tab.profile !== undefined &&
  ((own.deviceId != null && tab.computer.computerId === own.deviceId) ||
    (own.runnerId != null && tab.computer.computerId === own.runnerId));

/** Pure existence judgment for one phone tab record against Home's row and layout. */
export function settle(
  record: DeviceTabRecord,
  homeRow: Tab | undefined,
  homeLayout: TabLayout | undefined,
  own?: OwnDevice,
  inLayout = homeLayout !== undefined && tabLayoutIds(homeLayout).includes(record.tab.tabId),
): DeviceTabRecord | undefined {
  if (homeRow && !sameDevice(record, homeRow, own)) return undefined;
  if (homeRow && (homeRow.generation ?? 1) > record.tab.generation)
    return homeLayout && !inLayout
      ? undefined
      : {
          tab: asRecordTab(homeRow),
          closed: false,
          ...(homeLayout ? { at: homeLayout.revision } : {}),
        };
  const rec =
    homeRow &&
    (homeRow.computer.computerId !== record.tab.computer.computerId ||
      homeRow.computer.name !== record.tab.computer.name)
      ? { ...record, tab: { ...record.tab, computer: homeRow.computer } }
      : record;
  if (!homeLayout) return rec;
  if (rec.at === undefined)
    return !rec.closed && inLayout ? { ...rec, at: homeLayout.revision } : rec;
  if (homeLayout.revision < rec.at) return rec;
  if (!inLayout) return undefined;
  if (rec.closed) return { ...rec, closed: false, at: homeLayout.revision };
  return homeLayout.revision > rec.at ? { ...rec, at: homeLayout.revision } : rec;
}

/** This phone's own tab records and last consistent Home list, overlaid once at `#publish`. */
export class DeviceTabs {
  readonly records = new Map<TabId, DeviceTabRecord>();
  readonly #listeners = new Set<(home?: boolean, local?: boolean) => void>();
  readonly #closeSettled = new Set<(tabId: TabId) => void>();
  /** Tabs closed by command before delayed disk restore; see `recordClosed`. */
  #closedBeforeRestore: Map<TabId, number> | null = new Map();
  #homeList?: { readonly rows: ReadonlyMap<TabId, Tab>; readonly layout: TabLayout } | undefined;
  /** Bit 1: Home row arrived (or restored Home list cleared). Bit 2: local record state changed. */
  #pendingNotify = 0;
  readonly #pendingClosed: TabId[] = [];
  homeRows?: ReadonlyMap<TabId, Tab> | undefined;
  homeLayout?: TabLayout | undefined;
  deviceId: DeviceId | null = null;
  runnerId: string | null = null;

  get hasHomeList() {
    return this.#homeList !== undefined;
  }
  hasOpen = (tabId: TabId) => this.records.get(tabId)?.closed === false;
  hasPending = () => this.#pendingNotify > 0 || this.#pendingClosed.length > 0;
  subscribe(fn: (home?: boolean, local?: boolean) => void) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }
  onCloseSettled(fn: (tabId: TabId) => void) {
    this.#closeSettled.add(fn);
    return () => this.#closeSettled.delete(fn);
  }
  flushNotifications(): void {
    const closed = this.#pendingClosed.splice(0);
    const mode = this.#pendingNotify;
    this.#pendingNotify = 0;
    for (const tabId of closed) for (const fn of this.#closeSettled) fn(tabId);
    if (mode) for (const fn of this.#listeners) fn((mode & 1) !== 0, (mode & 2) !== 0);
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
    this.#pendingNotify |= 2;
  }

  note(
    tabId: TabId,
    url: string,
    name: string,
    base: Tab,
    generation = base.generation ?? 1,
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
    const at =
      (sameGen ? prev.at : undefined) ??
      (this.homeLayout && tabLayoutIds(this.homeLayout).includes(tabId)
        ? this.homeLayout.revision
        : undefined);
    if (
      sameGen &&
      !prev.closed &&
      prev.tab.url === nextUrl &&
      prev.tab.title === title &&
      prev.at === at
    )
      return false;
    this.records.set(tabId, {
      tab: asRecordTab({ ...(sameGen ? prev.tab : base), url: nextUrl, title }, generation),
      closed: false,
      ...(at !== undefined ? { at } : {}),
      ...(sameGen && prev.afterTabId ? { afterTabId: prev.afterTabId } : {}),
    });
    this.#pendingNotify |= 2;
    return true;
  }

  close(tabId: TabId, row: Tab): void {
    this.records.set(tabId, {
      tab: asRecordTab(this.records.get(tabId)?.tab ?? row),
      closed: true,
    });
    this.#pendingNotify |= 2;
  }

  discard(tabId: TabId): boolean {
    if (!this.records.has(tabId) || this.records.get(tabId)!.at !== undefined) return false;
    this.records.delete(tabId);
    this.#pendingNotify |= 2;
    return true;
  }

  recordAnswer(
    sent: readonly SentRecord[],
    layout: TabLayout,
    closeTabIds: readonly TabId[],
  ): void {
    const rejected = closeTabIds.length ? new Set(closeTabIds) : null;
    for (const item of sent) {
      const rec = this.records.get(item.tabId);
      if (!rec || rec.tab.generation !== item.generation) continue;
      if (rejected?.has(item.tabId)) {
        this.records.delete(item.tabId);
        if (rec.closed) this.#pendingClosed.push(item.tabId);
        this.#pendingNotify |= 2;
      } else if (rec.closed === item.closed && this.#bumpAt(item.tabId, rec, layout.revision))
        this.#pendingNotify |= 2;
    }
  }

  // `tab.close` proves Home had and ended each id at `layout.revision`, even when `at` was still unset.
  recordClosed(tabIds: readonly TabId[], layout: TabLayout): void {
    for (const id of tabIds) {
      const rec = this.records.get(id);
      if (rec && this.#bumpAt(id, rec, layout.revision)) this.#pendingNotify |= 2;
      this.#closedBeforeRestore?.set(
        id,
        Math.max(this.#closedBeforeRestore.get(id) ?? 0, layout.revision),
      );
    }
  }

  restore({ tabs, layout, records }: SavedTabs, deviceId?: DeviceId | null): void {
    if (deviceId !== undefined) this.deviceId ??= deviceId;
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
    this.#pendingNotify |= 2;
  }

  saved(): SavedTabs | null {
    if (!this.#homeList && !this.records.size) return null;
    const { rows, layout } = this.#homeList ?? { rows: new Map<TabId, Tab>(), layout: emptyLayout };
    const entries = [...this.records.values()].flatMap((r) => {
      const tab = savedTab(r.tab);
      return tab ? [{ ...r, tab }] : [];
    });
    const recordIds = new Set(entries.map((r) => r.tab.tabId));
    const tabs = [...rows.values()].flatMap((t) =>
      recordIds.has(t.tabId) ? [] : (savedTab(t) ?? []),
    );
    const kept = new Set([...tabs.map((t) => t.tabId), ...recordIds]);
    const left = new Set(tabLayoutIds(layout).filter((id) => !kept.has(id)));
    return {
      tabs,
      layout: { revision: layout.revision, items: dropTabs(layout.items, left) },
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
    this.#pendingNotify = this.#homeList !== undefined ? 1 : 0;
    this.records.clear();
    this.#closedBeforeRestore = new Map();
    this.#homeList = this.homeRows = this.homeLayout = undefined;
    this.#pendingClosed.length = 0;
    this.deviceId = null;
  }

  overlay(
    base: { rows: ReadonlyMap<TabId, Tab>; layout: TabLayout },
    home: { rows: ReadonlyMap<TabId, Tab>; layout: TabLayout | undefined; complete: boolean },
    previous: ReadonlyMap<TabId, Tab>,
    localClosed?: ReadonlyMap<TabId, number>,
    livePatches?: Map<TabId, LocalTabPatch>,
  ): { rows: ReadonlyMap<TabId, Tab>; layout: TabLayout } {
    const { rows, layout } = base;
    const { rows: homeRows, layout: homeLayout, complete } = home;
    const firstHomeLayout = this.homeLayout === undefined && homeLayout !== undefined;
    const prevHomeRows = this.homeRows;
    this.homeRows = homeRows;
    this.homeLayout = homeLayout;
    const own: OwnDevice = { deviceId: this.deviceId, runnerId: this.runnerId };
    const homeIds = homeLayout ? new Set(tabLayoutIds(homeLayout)) : undefined;
    let homeRowArrived = false;
    for (const [tabId, rec] of this.records) {
      const homeRow = homeRows.get(tabId);
      const next = settle(rec, homeRow, homeLayout, own, homeIds?.has(tabId) === true);
      if (!next) {
        this.records.delete(tabId);
        livePatches?.delete(tabId);
        if (rec.closed) this.#pendingClosed.push(tabId);
      } else {
        if (next !== rec) {
          this.records.set(tabId, next);
          if (next.tab.generation > rec.tab.generation) livePatches?.delete(tabId);
        }
        if (next.closed) livePatches?.delete(tabId);
        else if (homeRow && homeRow !== prevHomeRows?.get(tabId)) homeRowArrived = true;
      }
    }
    for (const [tabId, homeRow] of homeRows) {
      if (!this.records.has(tabId) && isOwnSaved(homeRow, own) && (!homeIds || homeIds.has(tabId)))
        this.records.set(tabId, {
          tab: asRecordTab(homeRow),
          closed: false,
          ...(homeLayout ? { at: homeLayout.revision } : {}),
        });
    }
    if (
      complete &&
      homeIds &&
      homeIds.size === homeRows.size &&
      [...homeIds].every((id) => homeRows.has(id))
    ) {
      const others = new Map<TabId, Tab>();
      for (const [id, tab] of homeRows) if (!this.records.has(id)) others.set(id, tab);
      this.#homeList = { rows: others, layout: homeLayout! };
    }
    if (firstHomeLayout && this.records.size) this.#pendingNotify |= 2;
    if (homeRowArrived) this.#pendingNotify |= 1;
    if (!this.records.size) return { rows, layout };

    const closedIds = new Set<TabId>();
    const open: DeviceTabRecord[] = [];
    for (const rec of this.records.values())
      if (rec.closed) closedIds.add(rec.tab.tabId);
      else if (!localClosed?.has(rec.tab.tabId)) open.push(rec);

    const projected = new Map(rows);
    for (const id of closedIds) projected.delete(id);
    let items = closedIds.size ? dropTabs(layout.items, closedIds) : layout.items;
    const inItems = new Set(tabLayoutIds({ items }));
    let copy: TabLayout["items"][number][] | undefined;
    for (const {
      tab: { tabId },
      afterTabId,
    } of open) {
      if (inItems.has(tabId)) continue;
      inItems.add(tabId);
      if (afterTabId) copy = [...withTabAfter(copy ?? items, tabId, afterTabId)];
      else (copy ??= [...items]).push({ kind: "tab", tabId });
    }
    if (copy) items = copy;

    const groupOf = new Map<TabId, Tab["groupId"]>();
    for (const item of items)
      if (item.kind === "group")
        for (const id of item.group.tabIds) groupOf.set(id, item.group.groupId);
    for (const rec of open) {
      const { tabId } = rec.tab;
      const base = projected.get(tabId);
      const live = livePatches?.get(tabId);
      const row = base ?? rec.tab;
      const groupId = groupOf.get(tabId) ?? null;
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
