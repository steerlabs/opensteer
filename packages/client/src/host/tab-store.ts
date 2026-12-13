import type { Tab, TabId, TabLayout } from "@opensteer/core";
import type { TabBootstrap, TabStream } from "@opensteer/protocol";
import { KeyedStreamReceiver, type KeyedStreamMessage } from "@opensteer/protocol/keyed-stream";
import type { TabsReadModel } from "./tabs-contract.js";
import { tabStrip, type TabStrip } from "./tab-strip.js";

type Listener = () => void;
type Meta = { layout: TabLayout };
const emptyLayout: TabLayout = { revision: 0, items: [] };

/** A mutation's answer: the layout it committed and the tabs it returned. */
export interface TabCommandEffect {
  readonly layout: TabLayout;
  readonly tabs?: readonly Tab[];
}

export interface LocalTabInsertOptions {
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

interface LocalTabEntry {
  readonly tab: Tab;
  readonly afterTabId?: TabId | undefined;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameTabFields(a: Tab, b: Tab): boolean {
  const keysA = Object.keys(a) as (keyof Tab)[];
  const keysB = Object.keys(b) as (keyof Tab)[];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!sameValue(a[key], b[key])) return false;
  }
  return true;
}

function insertLocalAfter(
  items: TabLayout["items"][number][],
  tabId: TabId,
  afterTabId: TabId | undefined,
): Tab["groupId"] {
  if (afterTabId) {
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!;
      if (item.kind === "tab" && item.tabId === afterTabId) {
        items.splice(index + 1, 0, { kind: "tab", tabId });
        return null;
      }
      if (item.kind === "group") {
        const memberIndex = item.group.tabIds.indexOf(afterTabId);
        if (memberIndex >= 0) {
          const nextIds = [...item.group.tabIds];
          nextIds.splice(memberIndex + 1, 0, tabId);
          items[index] = { kind: "group", group: { ...item.group, tabIds: nextIds } };
          return item.group.groupId;
        }
      }
    }
  }
  items.push({ kind: "tab", tabId });
  return null;
}

export function layoutTabIds(layout: TabLayout): TabId[] {
  return layout.items.flatMap((item) => (item.kind === "tab" ? [item.tabId] : item.group.tabIds));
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
  /** Maps locally closed TabId -> whether Host's authoritative rows have already contained it. */
  readonly #localClosed = new Map<TabId, boolean>();
  #rows: ReadonlyMap<TabId, Tab> = new Map();
  #layout: TabLayout = emptyLayout;
  #complete = false;
  #syncing = true;
  readonly #listeners = new Set<Listener>();
  readonly #structure = new Set<Listener>();
  readonly #tabs = new Map<TabId, Set<Listener>>();

  get rows(): ReadonlyMap<TabId, Tab> {
    return this.#rows;
  }
  get layout(): TabLayout {
    return this.#layout;
  }
  get complete(): boolean {
    return this.#complete;
  }
  get syncing(): boolean {
    return this.#syncing;
  }
  #strip: TabStrip | null = null;
  #stripOf: { layout: TabLayout; rows: ReadonlyMap<TabId, Tab> } | null = null;
  /** The layout as drawn: stable while only tab fields change. */
  get strip(): TabStrip {
    if (this.#strip && this.#stripOf?.layout === this.#layout && this.#stripOf.rows === this.#rows)
      return this.#strip;
    this.#strip = tabStrip(this.#layout, this.#rows, this.#strip ?? undefined);
    this.#stripOf = { layout: this.#layout, rows: this.#rows };
    return this.#strip;
  }
  get(tabId: string): Tab | undefined {
    return this.#rows.get(tabId as TabId);
  }
  isLocalProvisional(tabId: string): boolean {
    return this.#localTabs.has(tabId as TabId);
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
    this.#localClosed.delete(tab.tabId);
    if (this.#authoritativeRows.has(tab.tabId)) {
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
      this.#localPatches.set(tab.tabId, { ...this.#localPatches.get(tab.tabId), ...patch });
    } else {
      const previous = this.#localTabs.get(tab.tabId);
      const afterTabId =
        options?.afterTabId !== undefined ? options.afterTabId : previous?.afterTabId;
      this.#localTabs.set(tab.tabId, {
        tab,
        ...(afterTabId !== undefined ? { afterTabId } : {}),
      });
    }
    this.#publish();
  }

  /**
   * Updates local navigation/display fields (title, url, loading, progress, navigationError,
   * residency, security, history) at 0 ms without waiting for Host round-trips.
   */
  patchLocalTab(tabId: TabId, patch: LocalTabPatch): void {
    if (this.#localClosed.has(tabId)) return;
    const provisional = this.#localTabs.get(tabId);
    if (provisional) {
      this.#localTabs.set(tabId, {
        ...provisional,
        tab: { ...provisional.tab, ...patch },
      });
    } else if (!this.#authoritativeRows.has(tabId)) {
      return;
    }
    // Keep the patch alongside provisional tabs too so when Host confirms an earlier snapshot,
    // newer local navigation fields never flicker back to stale Host values.
    this.#localPatches.set(tabId, { ...this.#localPatches.get(tabId), ...patch });
    this.#publish();
  }

  /**
   * Immediately removes a locally closed tab from `rows` and `strip` at 0 ms while async
   * Host close/sync finishes.
   */
  markLocalClosed(tabId: TabId): void {
    this.#localTabs.delete(tabId);
    this.#localPatches.delete(tabId);
    this.#localClosed.set(tabId, this.#authoritativeRows.has(tabId));
    this.#publish();
  }

  /** Clears a pending local-close mask (for example when a non-Guest tab is reopened). */
  clearLocalClosed(tabId: TabId): void {
    if (this.#localClosed.delete(tabId)) this.#publish();
  }

  /**
   * Bootstrap's ordered prefix of the same snapshot the stream then completes.
   * A running or assembling stream is newer than any bootstrap, which is ignored.
   */
  seed(bootstrap: TabBootstrap): boolean {
    if (this.#receiver.state === "committed" || this.#receiver.state === "assembling") return false;
    this.#ahead = null;
    this.#receiver.seed(bootstrap.tabs as Tab[], { layout: bootstrap.layout as TabLayout });
    this.#complete = bootstrap.complete;
    this.#syncing = !bootstrap.complete;
    this.#publish();
    return true;
  }

  replaceCurrent(snapshot: TabBootstrap): boolean {
    if (snapshot.layout.revision < this.#layout.revision) return false;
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
    let authoritativeRows: ReadonlyMap<TabId, Tab> = base;
    if (this.#ahead) {
      const merged = new Map(base);
      const members = new Set(layoutTabIds(authoritativeLayout));
      for (const id of layoutTabIds(streamLayout)) if (!members.has(id)) merged.delete(id);
      for (const [id, tab] of this.#ahead.rows)
        if (members.has(id) && !base.has(id)) merged.set(id, tab);
      authoritativeRows = merged;
    }
    this.#authoritativeRows = new Map(authoritativeRows);

    // Reconcile local provisional overlay against authoritative Host state.
    for (const tabId of this.#localTabs.keys()) {
      if (authoritativeRows.has(tabId)) this.#localTabs.delete(tabId);
    }
    for (const [tabId, seenInHost] of this.#localClosed) {
      if (authoritativeRows.has(tabId)) this.#localClosed.set(tabId, true);
      else if (seenInHost) this.#localClosed.delete(tabId);
    }
    for (const [tabId, patch] of this.#localPatches) {
      const authRow = authoritativeRows.get(tabId);
      if (!authRow) {
        if (!this.#localTabs.has(tabId)) this.#localPatches.delete(tabId);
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
    const hasLocalClosed = this.#localClosed.size > 0;
    const hasLocalTabs = this.#localTabs.size > 0;
    const hasLocalPatches = this.#localPatches.size > 0;

    if (hasLocalClosed || hasLocalTabs || hasLocalPatches) {
      const projectedRows = new Map(authoritativeRows);
      for (const closedId of this.#localClosed.keys()) projectedRows.delete(closedId);

      const needsLayoutOverlay =
        hasLocalTabs ||
        (hasLocalClosed &&
          layoutTabIds(authoritativeLayout).some((id) => this.#localClosed.has(id)));
      const provisionalGroups = new Map<TabId, Tab["groupId"]>();
      if (needsLayoutOverlay) {
        const items: TabLayout["items"][number][] = [];
        for (const item of authoritativeLayout.items) {
          if (item.kind === "tab") {
            if (!this.#localClosed.has(item.tabId)) items.push(item);
          } else {
            const tabIds = item.group.tabIds.filter((id) => !this.#localClosed.has(id));
            if (tabIds.length) items.push({ kind: "group", group: { ...item.group, tabIds } });
          }
        }
        const present = new Set(
          items.flatMap((item) => (item.kind === "tab" ? [item.tabId] : item.group.tabIds)),
        );
        for (const [tabId, entry] of this.#localTabs) {
          if (this.#localClosed.has(tabId) || present.has(tabId)) continue;
          const groupId = insertLocalAfter(items, tabId, entry.afterTabId);
          provisionalGroups.set(tabId, groupId);
          present.add(tabId);
        }
        // Keep authoritative Host layout.revision untouched so Host updates always supersede cleanly.
        layout = { revision: authoritativeLayout.revision, items };
      }

      for (const [tabId, entry] of this.#localTabs) {
        if (this.#localClosed.has(tabId)) continue;
        const groupId = provisionalGroups.has(tabId)
          ? provisionalGroups.get(tabId)!
          : entry.tab.groupId;
        const baseLocal = entry.tab.groupId === groupId ? entry.tab : { ...entry.tab, groupId };
        const prev = previous.get(tabId);
        projectedRows.set(tabId, prev && sameTabFields(prev, baseLocal) ? prev : baseLocal);
      }

      for (const [tabId, patch] of this.#localPatches) {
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
    const sameLayout =
      this.#layout === layout ||
      (this.#layout.revision === layout.revision &&
        JSON.stringify(this.#layout) === JSON.stringify(layout));
    // The receiver patches its map in place; selectors need a new map to see a change.
    if (touched.length) this.#rows = new Map(rows);
    if (!sameLayout) this.#layout = layout;
    const structural = !sameLayout || touched.some((id) => previous.has(id) !== this.#rows.has(id));
    const status =
      this.#complete !== this.#status.complete || this.#syncing !== this.#status.syncing;
    this.#status = { complete: this.#complete, syncing: this.#syncing };
    if (structural || touched.length || status) this.#revision++;
    for (const id of touched) for (const listener of this.#tabs.get(id) ?? []) listener();
    if (structural) for (const listener of this.#structure) listener();
    if (structural || touched.length || status) for (const listener of this.#listeners) listener();
  }
  #status = { complete: false, syncing: true };
  #revision = 0;
  /** Counts every published change, for views that derive from many rows at once. */
  get revision(): number {
    return this.#revision;
  }
}
