import {
  BrowserProfileIdSchema,
  PageOpenUrlSchema,
  RunnerIdSchema,
  TabLayoutSchema,
  tabGroupOf,
  tabLayoutIds,
  withTab,
  withoutTabs,
  withTabAfter,
  type ClosedPosition,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import type { TabBootstrap, TabStream } from "@opensteer/protocol";
import { KeyedStreamReceiver, type KeyedStreamMessage } from "@opensteer/protocol/keyed-stream";
import { z } from "zod";
import {
  OutboxEntrySchema,
  openableUrl,
  SavedTabSchema,
  settledEntry,
  type OutboxEntry,
} from "./tab-outbox.js";
import { isGuestTab } from "./tab-pins.js";
import type { TabsReadModel } from "./tabs-contract.js";
import { tabStrip, type TabStrip } from "./tab-strip.js";

type Listener = () => void;
type Meta = { layout: TabLayout };
const emptyLayout: TabLayout = { revision: 0, items: [] };

/**
 * This device's own copy of the tabs, for a start without the Host: the list it last sent, and
 * what was done here that it has not answered.
 */
export const SavedTabsSchema = z.strictObject({
  tabs: z.array(SavedTabSchema),
  layout: TabLayoutSchema,
  outbox: z.array(OutboxEntrySchema),
});
export type SavedTabs = z.infer<typeof SavedTabsSchema>;
/** With the saved profiles kept on this device, which only the Host names. */
export const SavedDeviceTabsSchema = SavedTabsSchema.extend({
  profiles: z.array(
    z.strictObject({
      id: BrowserProfileIdSchema,
      name: z.string(),
      homeRunnerId: RunnerIdSchema,
    }),
  ),
});
export type SavedDeviceTabs = z.infer<typeof SavedDeviceTabsSchema>;

const savedTabFields = [
  "tabId",
  "kind",
  "computer",
  "profile",
  "groupId",
  "openedBy",
  "appName",
  "bundleId",
  "pluginId",
  "generation",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof Tab)[];

/** What a tab is, without its picture, who is in it, or what its page and computer were doing. */
function savedTab(tab: Tab): Tab {
  const saved = savedTabFields.flatMap((field) =>
    tab[field] === undefined ? [] : [[field, tab[field]] as const],
  );
  return {
    ...Object.fromEntries(saved),
    title: tab.title.slice(0, 1024),
    ...(tab.kind === "page" ? { url: openableUrl(tab.url) } : {}),
    state: "open",
    usedBy: [],
  } as unknown as Tab;
}

/** A mutation's answer: the layout it committed and the tabs it returned. */
export interface TabCommandEffect {
  readonly layout: TabLayout;
  readonly tabs?: readonly Tab[];
}

export interface LocalTabInsertOptions {
  /** A confirmed restore replaces its sleeping pin in the same publication. */
  readonly replaces?: TabId | undefined;
  readonly reopenAt?: ClosedPosition | undefined;
  readonly afterTabId?: TabId | undefined;
}

export type LocalTabPatch = Partial<
  Pick<
    Tab,
    | "title"
    | "url"
    | "state"
    | "loading"
    | "pendingUrl"
    | "progress"
    | "navigationError"
    | "residency"
    | "security"
    | "history"
    | "updatedAt"
    | "iconRef"
    | "preview"
  >
>;

interface LocalTabEntry extends LocalTabInsertOptions {
  readonly restoreRevision?: number;
  readonly tab: Tab;
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++) {
      if (!sameValue(a[index], b[index])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    if (!(key in right) || !sameValue(left[key], right[key])) return false;
  }
  return true;
}

function sameTabFields(a: Tab, b: Tab): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a) as (keyof Tab)[];
  if (keysA.length !== Object.keys(b).length) return false;
  for (let index = 0; index < keysA.length; index++) {
    const key = keysA[index]!;
    if (!(key in b) || !sameValue(a[key], b[key])) return false;
  }
  return true;
}

function sameTabLayout(a: TabLayout, b: TabLayout): boolean {
  if (a === b) return true;
  if (a.revision !== b.revision || a.items.length !== b.items.length) return false;
  for (let index = 0; index < a.items.length; index++) {
    const left = a.items[index]!;
    const right = b.items[index]!;
    if (left.kind !== right.kind) return false;
    if (left.kind === "tab") {
      if (right.kind !== "tab" || left.tabId !== right.tabId) return false;
      if ((left.pinned === true) !== (right.pinned === true)) return false;
      continue;
    }
    if (right.kind !== "group") return false;
    const lg = left.group;
    const rg = right.group;
    if (
      lg !== rg &&
      (lg.groupId !== rg.groupId ||
        lg.name !== rg.name ||
        lg.color !== rg.color ||
        lg.collapsed !== rg.collapsed ||
        lg.tabIds.length !== rg.tabIds.length ||
        lg.tabIds.some((id, memberIndex) => id !== rg.tabIds[memberIndex]))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The person's tab catalog on this device: the bootstrap prefix, completed and
 * patched by the Host's keyed `host.tabs` stream. A command's answer may run
 * ahead of the stream; it shows only while its layout is newer than the
 * stream's, so a late answer can never put back a tab the stream closed.
 *
 * Local device browser actions project at 0 ms through a provisional overlay
 * (`upsertLocalTab`, `patchLocalTab`, `markLocalClosed`) without mutating the
 * authoritative Host `layout.revision`, and cleanly merge/clear as Host confirms.
 */
export class TabStore implements TabsReadModel {
  readonly #receiver = new KeyedStreamReceiver<Tab, Meta, "tabId">({ key: "tabId" });
  #ahead: { layout: TabLayout; rows: Map<TabId, Tab> } | null = null;
  #authoritativeRows: ReadonlyMap<TabId, Tab> = new Map();
  readonly #localTabs = new Map<TabId, LocalTabEntry>();
  readonly #localPatches = new Map<TabId, LocalTabPatch>();
  /** A missing row only confirms a local close after the layout advances or the RPC acknowledges it. */
  readonly #localClosed = new Map<TabId, number>();
  /**
   * What was done to this device's own tabs and not yet answered, one entry a tab. A phone's
   * browser notes it here (`openHere`, `moveHere`, `closeHere`) and sends it from here.
   */
  readonly #outbox = new Map<TabId, OutboxEntry>();
  readonly #outboxListeners = new Set<Listener>();
  readonly #replacements = new Map<TabId, TabId>();
  /** A descriptor can change without a new layout. Keep it until that row's next stream update. */
  readonly #syncedRows = new Map<TabId, { base: Tab | undefined; tab: Tab }>();

  get pendingLocalCloseCount(): number {
    return this.#localClosed.size;
  }
  #rows = new Map<TabId, Tab>();
  #rowsSnapshot: ReadonlyMap<TabId, Tab> | undefined;
  #layout: TabLayout = emptyLayout;
  #complete = false;
  #syncing = true;
  readonly #listeners = new Set<Listener>();
  readonly #structure = new Set<Listener>();
  readonly #tabs = new Map<TabId, Set<Listener>>();

  get rows(): ReadonlyMap<TabId, Tab> {
    // Only whole-map consumers pay for a snapshot. Per-tab reads stay constant time.
    return (this.#rowsSnapshot ??= new Map(this.#rows));
  }
  get layout(): TabLayout {
    return this.#layout;
  }
  get complete(): boolean {
    return this.#complete;
  }
  /** Whether a whole list was ever known here, from the Host or saved, if only an empty one. */
  get listed(): boolean {
    return this.#listed;
  }
  #listed = false;
  get outbox(): ReadonlyMap<TabId, OutboxEntry> {
    return this.#outbox;
  }
  /** Fires when there may be more to send or save, never as the tabs shown change. */
  subscribeOutbox(listener: Listener): () => void {
    this.#outboxListeners.add(listener);
    return () => this.#outboxListeners.delete(listener);
  }
  get syncing(): boolean {
    return this.#syncing;
  }
  #strip: TabStrip | null = null;
  #stripVersion = -1;
  #structureVersion = 0;
  /** The layout as drawn: stable while only tab fields change. */
  get strip(): TabStrip {
    if (this.#strip && this.#stripVersion === this.#structureVersion) return this.#strip;
    const strip = tabStrip(this.#layout, this.#rows, this.#strip ?? undefined);
    this.#strip =
      strip !== this.#strip && this.#replacements.size
        ? { ...strip, replacements: new Map(this.#replacements) }
        : strip;
    this.#stripVersion = this.#structureVersion;
    return this.#strip;
  }
  get(tabId: string): Tab | undefined {
    return this.#rows.get(tabId as TabId);
  }
  isLocalProvisional(tabId: string): boolean {
    return (
      this.#localTabs.has(tabId as TabId) || this.#outbox.get(tabId as TabId)?.kind === "opened"
    );
  }
  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  /** Fires when the layout or the set of known tabs changes; never for a field patch. */
  subscribeStructure(listener: Listener): () => void {
    this.#structure.add(listener);
    return () => this.#structure.delete(listener);
  }
  subscribeTab(tabId: string, listener: Listener): () => void {
    let listeners = this.#tabs.get(tabId as TabId);
    if (!listeners) this.#tabs.set(tabId as TabId, (listeners = new Set()));
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#tabs.delete(tabId as TabId);
    };
  }

  /**
   * Immediately projects a locally-opened tab into `rows` and `strip` at 0 ms without
   * mutating the authoritative Host `layout.revision`. Automatically merges/clears once
   * the Host stream or command response confirms `tab.tabId`.
   */
  upsertLocalTab(tab: Tab, options?: LocalTabInsertOptions): void {
    const from = options?.replaces;
    if (from && from !== tab.tabId && options?.reopenAt && this.get(from)?.state === "asleep") {
      // A separate close would pick the neighbouring tab before the new ID was visible.
      this.#removeLocal(from);
      this.#replacements.set(from, tab.tabId);
    }
    const wasClosed = this.#localClosed.delete(tab.tabId);
    if (this.#authoritativeRows.has(tab.tabId) && options?.reopenAt) {
      // A split receipt can restore a tab already known to Home. Project
      // its position only until Home publishes its next layout revision.
      this.#localTabs.set(tab.tabId, {
        tab,
        reopenAt: options.reopenAt,
        restoreRevision: this.#layout.revision,
      });
    } else if (this.#authoritativeRows.has(tab.tabId)) {
      this.#localTabs.delete(tab.tabId);
      const patch: LocalTabPatch = {
        title: tab.title,
        state: tab.state,
        updatedAt: tab.updatedAt,
        ...(tab.url !== undefined ? { url: tab.url } : {}),
        ...(tab.loading !== undefined ? { loading: tab.loading } : {}),
        ...(tab.pendingUrl !== undefined ? { pendingUrl: tab.pendingUrl } : {}),
        ...(tab.progress !== undefined ? { progress: tab.progress } : {}),
        ...(tab.navigationError !== undefined ? { navigationError: tab.navigationError } : {}),
        ...(tab.residency !== undefined ? { residency: tab.residency } : {}),
        ...(tab.security !== undefined ? { security: tab.security } : {}),
        ...(tab.history !== undefined ? { history: tab.history } : {}),
      };
      if (!wasClosed && this.#rows.has(tab.tabId)) {
        this.patchLocalTab(tab.tabId, patch);
        return;
      }
      this.#localPatches.set(tab.tabId, { ...this.#localPatches.get(tab.tabId), ...patch });
    } else {
      const previous = this.#localTabs.get(tab.tabId);
      const afterTabId =
        options?.afterTabId !== undefined ? options.afterTabId : previous?.afterTabId;
      const reopenAt = options?.reopenAt ?? previous?.reopenAt;
      if (
        !from &&
        !wasClosed &&
        previous &&
        previous.afterTabId === afterTabId &&
        previous.reopenAt === reopenAt &&
        sameTabFields(previous.tab, tab)
      ) {
        return;
      }
      this.#localTabs.set(tab.tabId, {
        tab,
        ...(afterTabId !== undefined ? { afterTabId } : {}),
        ...(reopenAt ? { reopenAt } : {}),
      });
    }
    this.#publish();
  }

  /**
   * Updates local navigation/display fields (title, url, loading, progress, navigationError,
   * residency, security, history) at 0 ms without waiting for Host round-trips.
   *
   * Runs on an O(1) non-structural fast path: never triggers `#structure` listeners, never
   * rebuilds `strip` or `layout`, and short-circuits completely on no-op patches.
   */
  patchLocalTab(tabId: TabId, patch: LocalTabPatch): void {
    const entry = this.#outbox.get(tabId);
    if (this.#localClosed.has(tabId) || entry?.kind === "closed") return;
    const provisional =
      this.#localTabs.get(tabId) ?? (entry?.kind === "opened" ? entry : undefined);
    const authRow = this.#authoritativeRows.get(tabId);
    if (!provisional && !authRow) return;
    const current = this.#rows.get(tabId);
    if (!current) return;

    let changed = false;
    let nextTab: Tab | null = null;
    let nextPatch = this.#localPatches.get(tabId);
    let patchMutated = false;

    for (const key of Object.keys(patch) as (keyof LocalTabPatch)[]) {
      const value = patch[key];
      if (!sameValue(current[key], value)) {
        changed = true;
        nextTab ??= { ...current };
        (nextTab as Record<string, unknown>)[key] = value;
      }
      // Keep the patch alongside provisional tabs too so when Host confirms an earlier snapshot,
      // newer local navigation fields never flicker back to stale Host values.
      if (authRow && sameValue(authRow[key], value)) {
        if (nextPatch && key in nextPatch) {
          if (!patchMutated) {
            nextPatch = { ...nextPatch };
            patchMutated = true;
          }
          delete (nextPatch as Record<string, unknown>)[key];
        }
      } else if (!nextPatch || !(key in nextPatch) || !sameValue(nextPatch[key], value)) {
        if (!patchMutated) {
          nextPatch = nextPatch ? { ...nextPatch } : {};
          patchMutated = true;
        }
        (nextPatch as Record<string, unknown>)[key] = value;
      }
    }

    if (patchMutated) {
      if (nextPatch && Object.keys(nextPatch).length > 0) this.#localPatches.set(tabId, nextPatch);
      else this.#localPatches.delete(tabId);
    }

    if (!changed || !nextTab) return;

    if (provisional) {
      const tab = { ...provisional.tab, ...patch };
      if (provisional === entry) this.#outbox.set(tabId, { ...entry, tab });
      else this.#localTabs.set(tabId, { ...provisional, tab });
    }
    this.#rows.set(tabId, nextTab);
    this.#rowsSnapshot = undefined;
    this.#revision++;
    for (const listener of this.#tabs.get(tabId) ?? []) listener();
    for (const listener of this.#listeners) listener();
  }

  /** A cancelled native allocation never reached sync, so no Host close will acknowledge it. */
  discardUnregisteredTab(tabId: TabId): void {
    if (!this.isLocalProvisional(tabId)) return;
    this.#localTabs.delete(tabId);
    this.#outbox.delete(tabId);
    this.#localPatches.delete(tabId);
    this.#publish();
  }

  /** This device let go of the tab's page and the tab stays: the Host's row speaks for it again. */
  releaseLocalTab(tabId: TabId): void {
    if (this.#localPatches.delete(tabId)) this.#publish();
  }

  /**
   * Immediately removes a locally closed tab from `rows` and `strip` at 0 ms while async
   * Host close/sync finishes.
   */
  markLocalClosed(tabId: TabId): void {
    if (this.#removeLocal(tabId)) this.#publish();
  }
  #removeLocal(tabId: TabId): boolean {
    const hadLocal = this.#localTabs.delete(tabId);
    const hadPatch = this.#localPatches.delete(tabId);
    if (this.#localClosed.has(tabId) && !hadLocal && !hadPatch) return false;
    this.#localClosed.set(tabId, this.#layout.revision);
    return true;
  }

  /** A tab opened in this device's own browser. */
  openHere(tab: Tab, afterTabId?: TabId): void {
    this.#outbox.set(tab.tabId, {
      kind: "opened",
      tab,
      ...(afterTabId ? { afterTabId } : {}),
      from: [],
    });
    this.#publish();
    this.#outboxChanged();
  }

  /** A listed tab whose page here has gone to another address, as `patchLocalTab` shows. */
  moveHere(tabId: TabId, url: string, name: string, generation: number | undefined): void {
    const title = name.slice(0, 1024);
    const row = this.#authoritativeRows.get(tabId);
    const entry = this.#outbox.get(tabId);
    // Nowhere a tab opens again: it stays at the last address that does. An opened one's own row
    // says where it is.
    if (!row || !PageOpenUrlSchema.safeParse(url).success || (entry && entry.kind !== "moved"))
      return;
    if ((entry ?? row).url === url && (!entry || entry.title === title)) return;
    const from = entry?.from ?? [openableUrl(row.url)];
    if (from.every((each) => each === url)) this.#outbox.delete(tabId);
    else
      this.#outbox.set(tabId, {
        kind: "moved",
        tabId,
        url,
        title,
        ...(generation === undefined ? {} : { generation }),
        from,
        ...(isGuestTab(row) ? { guest: true } : {}),
      });
    this.#outboxChanged();
  }

  /** A tab of this device's own closed here. It leaves at once, and waits for the Host's answer. */
  closeHere(tabId: TabId): void {
    if (this.#outbox.get(tabId)?.kind === "closed") return;
    const row = this.#rows.get(tabId);
    const { generation } = this.#authoritativeRows.get(tabId) ?? {};
    this.#localPatches.delete(tabId);
    this.#outbox.set(tabId, {
      kind: "closed",
      tabId,
      ...(generation === undefined ? {} : { generation }),
      ...(!row || isGuestTab(row) ? { guest: true } : {}),
    });
    this.#publish();
    this.#outboxChanged();
  }

  /** As a sync leaves: until it is answered, the Host may hold these addresses or not. */
  sendingLocal(tabs: readonly { readonly tabId: TabId; readonly url: string }[]): void {
    for (const { tabId, url } of tabs) {
      const entry = this.#outbox.get(tabId);
      if (entry && entry.kind !== "closed" && !entry.from.includes(url))
        this.#outbox.set(tabId, { ...entry, from: [...entry.from, url] });
    }
  }

  #outboxChanged(): void {
    for (const listener of this.#outboxListeners) listener();
  }

  /**
   * Apply a partial sync atomically, preserving every untouched row and newer stream layout.
   * `acknowledged` and `sent` are what it answers.
   */
  applyLocalSync(
    effect: TabCommandEffect & { closeTabIds: readonly TabId[] },
    acknowledged: readonly TabId[] = [],
    sent: readonly { readonly tabId: TabId; readonly url: string }[] = [],
  ): void {
    const current = effect.layout.revision >= this.#layout.revision;
    const members = new Set(tabLayoutIds(effect.layout));
    if (current) {
      if (effect.layout.revision > this.#layout.revision)
        this.#ahead = { layout: effect.layout, rows: this.#ahead?.rows ?? new Map() };
      for (const tab of effect.tabs ?? []) {
        if (!members.has(tab.tabId)) continue;
        const base = this.#receiver.rows.get(tab.tabId);
        const known = this.#authoritativeRows.get(tab.tabId);
        if (known && known.updatedAt > tab.updatedAt) continue;
        if (!base && this.#ahead) {
          // A row-only refresh can still predate this registration.
          this.#ahead.rows.set(tab.tabId, tab);
          this.#syncedRows.delete(tab.tabId);
        } else if (base && sameTabFields(base, tab)) this.#syncedRows.delete(tab.tabId);
        else this.#syncedRows.set(tab.tabId, { base, tab });
      }
    }
    for (const id of effect.closeTabIds) {
      // Even a late rejection ends a provisional page. A newer authoritative
      // row, however, may be a saved page that has since been reopened.
      if (!current && this.#authoritativeRows.has(id)) continue;
      this.#localTabs.delete(id);
      this.#localPatches.delete(id);
      this.#syncedRows.delete(id);
      if (this.#authoritativeRows.has(id) && members.has(id))
        this.#localClosed.set(id, effect.layout.revision);
      else this.#localClosed.delete(id);
    }
    for (const id of acknowledged) {
      const barrier = this.#localClosed.get(id);
      if (barrier !== undefined && barrier <= effect.layout.revision && !members.has(id))
        this.#localClosed.delete(id);
      if (this.#outbox.get(id)?.kind === "closed") this.#outbox.delete(id);
    }
    for (const { tabId, url } of sent) {
      const entry = this.#outbox.get(tabId);
      // Closed since: still to be sent.
      if (!entry || entry.kind === "closed") continue;
      if (effect.closeTabIds.includes(tabId) || (entry.kind === "moved" && entry.url === url))
        this.#outbox.delete(tabId);
      // Gone further since, or not yet in the Host's list: where the Host has it is what was sent.
      else this.#outbox.set(tabId, { ...entry, from: [url] });
    }
    this.#publish();
    if (acknowledged.length || sent.length) this.#outboxChanged();
  }

  /** Clears a pending local-close mask (for example when a non-Guest tab is reopened). */
  clearLocalClosed(tabId: TabId): void {
    const closedHere = this.#outbox.get(tabId)?.kind === "closed" && this.#outbox.delete(tabId);
    if (this.#localClosed.delete(tabId) || closedHere) this.#publish();
  }

  /** Null before any list or tab is known: there is nothing to start from. */
  saved(): SavedTabs | null {
    if (!this.#listed && !this.#outbox.size) return null;
    const tabs = [...this.#authoritativeRows.values()].filter(
      (tab) => !isGuestTab(tab) && this.#outbox.get(tab.tabId)?.kind !== "closed",
    );
    const kept = new Set(tabs.map(({ tabId }) => tabId));
    const { revision, items } = this.#ahead?.layout ?? this.#receiver.meta?.layout ?? emptyLayout;
    const left = new Set(tabLayoutIds({ items }).filter((tabId) => !kept.has(tabId)));
    return {
      tabs: tabs.map(savedTab),
      layout: {
        revision,
        items: withoutTabs(items, left).filter(
          (item) => item.kind === "tab" || item.group.tabIds.length > 0,
        ),
      },
      outbox: [...this.#outbox.values()].flatMap((entry) => {
        const saved = entry.kind === "opened" ? { ...entry, tab: savedTab(entry.tab) } : entry;
        return OutboxEntrySchema.safeParse(saved).data ?? [];
      }),
    };
  }

  /** Shows the saved list until the Host's own arrives, which wins even where it came first. */
  restore({ tabs, layout, outbox }: SavedTabs): void {
    for (const entry of outbox) {
      const { tabId } = entry.kind === "opened" ? entry.tab : entry;
      if (!this.#outbox.has(tabId)) this.#outbox.set(tabId, entry);
    }
    if (!this.#listed && !this.#receiver.rows.size && !this.#receiver.meta?.layout.revision)
      this.#receiver.seed(tabs, { layout });
    this.#listed = true;
    this.#publish();
    this.#outboxChanged();
  }

  /**
   * Bootstrap's ordered prefix of the same snapshot the stream then completes.
   * A running or assembling stream is newer than any bootstrap, which is ignored.
   */
  seed(bootstrap: TabBootstrap): boolean {
    if (this.#receiver.state === "committed" || this.#receiver.state === "assembling") return false;
    this.#ahead = null;
    this.#syncedRows.clear();
    this.#receiver.seed(bootstrap.tabs as Tab[], { layout: bootstrap.layout as TabLayout });
    this.#complete = bootstrap.complete;
    this.#syncing = !bootstrap.complete;
    this.#publish();
    return true;
  }

  replaceCurrent(snapshot: TabBootstrap): boolean {
    if (snapshot.layout.revision < this.#layout.revision) return false;
    this.#syncedRows.clear();
    this.#receiver.seed(snapshot.tabs as Tab[], { layout: snapshot.layout as TabLayout });
    this.#complete = snapshot.complete;
    this.#syncing = !snapshot.complete;
    this.#publish();
    return true;
  }

  /**
   * A read of the tab rows alone. They are paired with the layout the stream itself holds, never
   * with a command's answer running ahead of it: that answer stays shown until a layout at least
   * as new confirms it, so rows read before a tab opened cannot take that tab away.
   */
  replaceRows(tabs: readonly Tab[], complete: boolean): void {
    this.#syncedRows.clear();
    this.#receiver.seed(tabs as Tab[], { layout: this.#receiver.meta?.layout ?? emptyLayout });
    this.#complete = complete;
    this.#syncing = !complete;
    this.#publish();
  }

  /**
   * A read of the layout alone, judged against the stream's own layout. The rows kept are the
   * authoritative ones shown, never provisional local-only entries.
   */
  replaceLayout(layout: TabLayout): boolean {
    const held = this.#receiver.meta?.layout ?? emptyLayout;
    if (layout.revision < held.revision) return false;
    this.#receiver.seed([...this.#authoritativeRows.values()], { layout });
    this.#publish();
    return true;
  }

  markInventoryStale(): void {
    this.#complete = false;
    this.#syncing = true;
    this.#publish();
  }

  /** "resync" asks the caller to request a fresh stream; the rows shown stay until it lands. */
  apply(message: TabStream): "applied" | "staged" | "resync" {
    const result = this.#receiver.apply(message as KeyedStreamMessage<Tab, Meta, "tabId">);
    if (result === "applied") {
      if (message.op === "end") this.#syncedRows.clear();
      this.#complete = true;
      this.#syncing = false;
    } else if (result === "resync") this.#syncing = true;
    this.#publish();
    return result;
  }

  /** The connection dropped: keep showing what is known until the Host restarts the stream. */
  disconnected(): void {
    this.#receiver.stale();
    this.#syncing = true;
    this.#publish();
  }

  /**
   * Applies a command's committed layout and returned tabs when they are newer
   * than what the stream has shown. Anything at or below the shown revision is
   * already reflected, or superseded, and is ignored. Returns true only while
   * this answer is still current after notifying subscribers.
   */
  applyCommand(effect: TabCommandEffect): boolean {
    if (effect.layout.revision <= this.#layout.revision) return false;
    const rows = new Map(this.#ahead?.rows);
    for (const tab of effect.tabs ?? []) rows.set(tab.tabId, tab);
    this.#ahead = { layout: effect.layout, rows };
    this.#publish();
    return this.#layout.revision === effect.layout.revision;
  }

  clear(): void {
    this.#ahead = null;
    this.#localTabs.clear();
    this.#localPatches.clear();
    this.#localClosed.clear();
    this.#outbox.clear();
    this.#listed = false;
    this.#syncedRows.clear();
    this.#authoritativeRows = new Map();
    this.#receiver.seed([], { layout: emptyLayout });
    this.#complete = false;
    this.#syncing = true;
    this.#publish();
  }

  #publish(): void {
    const base = this.#receiver.rows as ReadonlyMap<TabId, Tab>;
    const streamLayout = this.#receiver.meta?.layout ?? emptyLayout;
    if (this.#ahead && this.#ahead.layout.revision <= streamLayout.revision) this.#ahead = null;
    const authoritativeLayout = this.#ahead?.layout ?? streamLayout;
    const authoritativeRows = new Map(base);
    if (this.#ahead) {
      const members = new Set(tabLayoutIds(authoritativeLayout));
      for (const id of tabLayoutIds(streamLayout))
        if (!members.has(id)) authoritativeRows.delete(id);
      for (const [id, tab] of this.#ahead.rows)
        if (members.has(id) && !base.has(id)) authoritativeRows.set(id, tab);
    }
    if (this.#syncedRows.size) {
      const members = new Set(tabLayoutIds(authoritativeLayout));
      for (const [id, synced] of this.#syncedRows) {
        if (base.get(id) !== synced.base || !members.has(id)) this.#syncedRows.delete(id);
        else authoritativeRows.set(id, synced.tab);
      }
    }
    // A reconnect can send only a prefix. Losing a known row here tells the native
    // browser to destroy the page, even though the layout still contains it.
    if (!this.#complete && this.#authoritativeRows.size) {
      for (const id of tabLayoutIds(authoritativeLayout)) {
        const previous = this.#authoritativeRows.get(id);
        if (previous && !authoritativeRows.has(id)) authoritativeRows.set(id, previous);
      }
    }
    this.#authoritativeRows = authoritativeRows;
    this.#listed ||= this.#complete;

    // Reconcile local provisional overlay against authoritative Host state.
    for (const [tabId, entry] of this.#localTabs) {
      if (
        entry.restoreRevision !== undefined
          ? entry.restoreRevision !== authoritativeLayout.revision
          : authoritativeRows.has(tabId)
      )
        this.#localTabs.delete(tabId);
    }
    if (this.#complete && this.#localClosed.size) {
      const members = new Set(tabLayoutIds(authoritativeLayout));
      for (const [tabId, barrier] of this.#localClosed) {
        if (streamLayout.revision > barrier && !members.has(tabId) && !authoritativeRows.has(tabId))
          this.#localClosed.delete(tabId);
      }
    }
    // The outbox is drawn as the rest of the overlay is, less what the Host's list has settled.
    const localTabs = new Map<TabId, LocalTabEntry>(this.#localTabs);
    const localClosed = new Set(this.#localClosed.keys());
    const patches = new Map<TabId, LocalTabPatch>();
    const listed = new Set(this.#outbox.size ? tabLayoutIds(authoritativeLayout) : []);
    for (const [tabId, held] of this.#outbox) {
      const entry = settledEntry(held, authoritativeRows.get(tabId), {
        complete: this.#complete,
        placed: listed.has(tabId),
      });
      if (!entry) this.#outbox.delete(tabId);
      else if (entry !== held) this.#outbox.set(tabId, entry);
      if (entry?.kind === "opened") localTabs.set(tabId, entry);
      else if (entry?.kind === "closed") localClosed.add(tabId);
      else if (entry) patches.set(tabId, { title: entry.title, url: entry.url });
    }
    for (const [tabId, patch] of this.#localPatches) {
      const authRow = authoritativeRows.get(tabId);
      if (!authRow) {
        if (!localTabs.has(tabId)) this.#localPatches.delete(tabId);
        continue;
      }
      const remaining: Record<string, unknown> = {};
      let kept = false;
      for (const [key, value] of Object.entries(patch)) {
        if (!sameValue(authRow[key as keyof Tab], value)) {
          remaining[key] = value;
          kept = true;
        }
      }
      if (kept) this.#localPatches.set(tabId, remaining as LocalTabPatch);
      else this.#localPatches.delete(tabId);
    }

    const previous = this.#rows;
    let rows: ReadonlyMap<TabId, Tab> = authoritativeRows;
    let layout: TabLayout = authoritativeLayout;
    // What a page here shows now goes before what was last noted of it.
    for (const [tabId, patch] of this.#localPatches)
      patches.set(tabId, { ...patches.get(tabId), ...patch });
    const hasLocalClosed = localClosed.size > 0;
    const hasLocalTabs = localTabs.size > 0;
    const hasLocalPatches = patches.size > 0;

    if (hasLocalClosed || hasLocalTabs || hasLocalPatches) {
      const projectedRows = new Map(authoritativeRows);
      for (const closedId of localClosed) projectedRows.delete(closedId);

      const needsLayoutOverlay =
        hasLocalTabs ||
        (hasLocalClosed && tabLayoutIds(authoritativeLayout).some((id) => localClosed.has(id)));
      const provisionalGroups = new Map<TabId, Tab["groupId"]>();
      if (needsLayoutOverlay) {
        let items: TabLayout["items"][number][] = [];
        for (const item of authoritativeLayout.items) {
          if (item.kind === "tab") {
            if (!localClosed.has(item.tabId)) items.push(item);
          } else {
            const tabIds = item.group.tabIds.filter((id) => !localClosed.has(id));
            if (tabIds.length) items.push({ kind: "group", group: { ...item.group, tabIds } });
          }
        }
        const present = new Set(tabLayoutIds({ items }));
        for (const [tabId, entry] of localTabs) {
          if (localClosed.has(tabId)) continue;
          if (present.has(tabId)) {
            if (entry.restoreRevision === undefined) continue;
            items = withoutTabs(items, new Set([tabId]));
          }
          items = entry.reopenAt
            ? withTab(items, tabId, entry.reopenAt)
            : entry.afterTabId
              ? withTabAfter(items, tabId, entry.afterTabId)
              : withTab(items, tabId);
          provisionalGroups.set(tabId, tabGroupOf({ items }, tabId));
          present.add(tabId);
        }
        // Keep authoritative Host layout.revision untouched so Host updates always supersede cleanly.
        layout = { revision: authoritativeLayout.revision, items };
      }

      for (const [tabId, entry] of localTabs) {
        if (localClosed.has(tabId)) continue;
        const groupId = provisionalGroups.has(tabId)
          ? provisionalGroups.get(tabId)!
          : entry.tab.groupId;
        const baseLocal = entry.tab.groupId === groupId ? entry.tab : { ...entry.tab, groupId };
        const prev = previous.get(tabId);
        projectedRows.set(tabId, prev && sameTabFields(prev, baseLocal) ? prev : baseLocal);
      }

      for (const [tabId, patch] of patches) {
        const current = projectedRows.get(tabId);
        if (!current) continue;
        const candidate: Tab = { ...current, ...patch };
        const prev = previous.get(tabId);
        projectedRows.set(tabId, prev && sameTabFields(prev, candidate) ? prev : candidate);
      }

      rows = projectedRows;
    }

    const touched: TabId[] = [];
    for (const [id, tab] of rows) if (previous.get(id) !== tab) touched.push(id);
    for (const id of previous.keys()) if (!rows.has(id)) touched.push(id);
    const sameLayout = sameTabLayout(this.#layout, layout);
    // The receiver patches its map in place; selectors need a new map to see a change.
    if (touched.length) {
      this.#rows = new Map(rows);
      this.#rowsSnapshot = undefined;
    }
    if (!sameLayout) this.#layout = layout;
    const structural = !sameLayout || touched.some((id) => previous.has(id) !== this.#rows.has(id));
    if (structural) {
      for (const [from, to] of this.#replacements)
        if (this.#rows.has(from) || !this.#rows.has(to)) this.#replacements.delete(from);
      this.#structureVersion++;
    }
    const known = { complete: this.#complete, listed: this.#listed, syncing: this.#syncing };
    const status = !sameValue(known, this.#status);
    this.#status = known;
    if (structural || touched.length || status) this.#revision++;
    for (const id of touched) for (const listener of this.#tabs.get(id) ?? []) listener();
    if (structural) for (const listener of this.#structure) listener();
    if (structural || touched.length || status) for (const listener of this.#listeners) listener();
  }
  #status = { complete: false, listed: false, syncing: true };
  #revision = 0;
  /** Counts every published change, for views that derive from many rows at once. */
  get revision(): number {
    return this.#revision;
  }
}
