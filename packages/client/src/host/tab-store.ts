import {
  tabGroupOf,
  tabLayoutIds,
  tabReopenedSince,
  withTab,
  withoutTabs,
  withTabAfter,
  type ClosedPosition,
  type DeviceId,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import type { TabBootstrap, TabStream } from "@opensteer/protocol";
import { browserPageSite } from "@opensteer/protocol";
import { KeyedStreamReceiver, type KeyedStreamMessage } from "@opensteer/protocol/keyed-stream";
import { DeviceTabs, type SavedTabs } from "./device-tabs.js";
import type { TabsReadModel } from "./tabs-contract.js";
import { tabStrip, type TabStrip } from "./tab-strip.js";

type Listener = () => void;
type Meta = { layout: TabLayout };
const emptyLayout: TabLayout = { revision: 0, items: [] };

/** A mutation's answer: the layout it committed and the tabs it returned. */
export interface TabCommandEffect {
  readonly layout: TabLayout;
  readonly tabs?: readonly Tab[];
  readonly closed?: readonly TabId[];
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

// A local navigation may lead the Home. Hide the previous origin's mark
// without pinning a null override on top of the incoming new reference.
function patchedTab(tab: Tab, patch: LocalTabPatch): Tab {
  if (
    tab.iconRef &&
    patch.iconRef === undefined &&
    patch.url !== undefined &&
    browserPageSite(tab.url ?? "") !== browserPageSite(patch.url ?? "")
  )
    return { ...tab, ...patch, iconRef: null };
  return { ...tab, ...patch };
}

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

export function sameTabFields(a: Tab, b: Tab): boolean {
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
  /**
   * Tabs closed here, by the layout revision and the generation each was closed at. A missing row
   * only confirms the close after the layout advances or the RPC acknowledges it. A row of the tab
   * opened again since is another page, which this close says nothing about.
   */
  readonly #localClosed = new Map<
    TabId,
    { readonly revision: number; readonly generation: number }
  >();
  readonly #replacements = new Map<TabId, TabId>();
  /** A descriptor can change without a new layout. Keep it until that row's next stream update. */
  readonly #syncedRows = new Map<TabId, { base: Tab | undefined; tab: Tab }>();
  /** A phone's own tabs. Any other device has none, and the Home's list is all there is. */
  deviceTabs: DeviceTabs | undefined;

  useDeviceTabs(id: { runnerId?: string | null; deviceId?: DeviceId | null } = {}): DeviceTabs {
    const tabs = (this.deviceTabs ??= new DeviceTabs());
    const { runnerId, deviceId } = tabs;
    Object.assign(tabs, id);
    // Which tabs are this device's follows from who it is.
    if (tabs.runnerId !== runnerId || tabs.deviceId !== deviceId) this.#publish();
    return tabs;
  }
  updateDeviceTabs<T>(update: (tabs: DeviceTabs) => T): T | undefined {
    const result = this.deviceTabs && update(this.deviceTabs);
    if (this.deviceTabs?.changed) this.#publish();
    return result;
  }
  /** Shows what this phone saved until the Home answers, and never in place of what it sent. */
  restoreDeviceTabs(saved: SavedTabs, deviceId?: DeviceId | null): void {
    this.deviceTabs?.restore(saved, deviceId);
    const layout = this.#receiver.meta?.layout;
    this.#receiver.seed(
      this.#receiver.rows.size || this.#complete
        ? [...this.#receiver.rows.values()]
        : (saved.tabs as Tab[]),
      // Any layout the Home sends is newer than revision 0.
      { layout: layout?.revision ? layout : { revision: 0, items: saved.layout.items } },
    );
    this.#publish();
  }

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
  /**
   * The latest generation of a tab held here: listed by the Home, opened here, or closed here.
   * `tabReopenedSince` says whether what is told of an earlier one is still about it.
   */
  generationOf(tabId: TabId): number {
    return Math.max(
      this.#rows.get(tabId)?.generation ?? 1,
      this.#authoritativeRows.get(tabId)?.generation ?? 1,
      this.#localClosed.get(tabId)?.generation ?? 1,
    );
  }
  isLocalProvisional(tabId: string): boolean {
    const id = tabId as TabId;
    return (
      this.#localTabs.has(id) ||
      (this.deviceTabs?.isOpen(id) === true && !this.#authoritativeRows.has(id))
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
    if (this.#localClosed.has(tabId)) return;
    const provisional = this.#localTabs.get(tabId);
    const authRow = this.#authoritativeRows.get(tabId);
    const current = this.#rows.get(tabId);
    if (!current) return;

    let changed = false;
    let nextPatch = this.#localPatches.get(tabId);
    let patchMutated = false;

    for (const key of Object.keys(patch) as (keyof LocalTabPatch)[]) {
      const value = patch[key];
      if (!sameValue(current[key], value)) changed = true;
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

    if (!changed) return;

    if (provisional) {
      this.#localTabs.set(tabId, {
        ...provisional,
        tab: patchedTab(provisional.tab, patch),
      });
    }
    this.#rows.set(tabId, patchedTab(current, patch));
    this.#rowsSnapshot = undefined;
    this.#revision++;
    for (const listener of this.#tabs.get(tabId) ?? []) listener();
    for (const listener of this.#listeners) listener();
  }

  /** A cancelled native allocation never reached sync, so no Host close will acknowledge it. */
  discardUnregisteredTab(tabId: TabId): void {
    if (!this.#localTabs.delete(tabId)) return;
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
    const { revision } = this.#layout;
    this.#localClosed.set(tabId, { revision, generation: this.generationOf(tabId) });
    return true;
  }

  /** Apply a partial sync atomically, preserving every untouched row and newer stream layout. */
  applyLocalSync(
    effect: TabCommandEffect & { closeTabIds: readonly TabId[] },
    acknowledged: readonly TabId[] = [],
    /** The generation each tab had when the Home was told of it: its refusal is of that one. */
    told: ReadonlyMap<TabId, number> = new Map(),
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
        const older = (known?.generation ?? 1) < (tab.generation ?? 1);
        if (known && !older && known.updatedAt > tab.updatedAt) continue;
        if (!base && this.#ahead) {
          // A row-only refresh can still predate this registration.
          this.#ahead.rows.set(tab.tabId, tab);
          this.#syncedRows.delete(tab.tabId);
        } else if (base && sameTabFields(base, tab)) this.#syncedRows.delete(tab.tabId);
        else this.#syncedRows.set(tab.tabId, { base, tab });
      }
    }
    const { revision } = effect.layout;
    for (const id of effect.closeTabIds) {
      const generation = this.generationOf(id);
      if (tabReopenedSince(generation, told.get(id) ?? generation)) continue;
      // Even a late rejection ends a provisional page. A newer authoritative
      // row, however, may be a saved page that has since been reopened.
      if (!current && this.#authoritativeRows.has(id)) continue;
      this.#localTabs.delete(id);
      this.#localPatches.delete(id);
      this.#syncedRows.delete(id);
      if (this.#authoritativeRows.has(id) && members.has(id))
        this.#localClosed.set(id, { revision, generation });
      else this.#localClosed.delete(id);
    }
    for (const id of acknowledged) {
      const barrier = this.#localClosed.get(id)?.revision;
      if (barrier !== undefined && barrier <= effect.layout.revision && !members.has(id))
        this.#localClosed.delete(id);
    }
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
    const newer = effect.layout.revision > this.#layout.revision;
    this.deviceTabs?.closedByHome(effect.closed ?? [], newer);
    if (newer) {
      const rows = new Map(this.#ahead?.rows);
      for (const tab of effect.tabs ?? []) rows.set(tab.tabId, tab);
      this.#ahead = { layout: effect.layout, rows };
    }
    if (newer || this.deviceTabs?.changed) this.#publish();
    return newer && this.#layout.revision === effect.layout.revision;
  }

  /** `samePerson`: only the Home's history is another, and a phone's own tabs outlive it. */
  clear(samePerson = false): void {
    this.#ahead = null;
    this.#localTabs.clear();
    this.#localPatches.clear();
    this.#localClosed.clear();
    this.#syncedRows.clear();
    if (samePerson) this.deviceTabs?.forgetHome();
    else this.deviceTabs?.clear();
    this.#authoritativeRows = new Map();
    this.#receiver.seed([], { layout: emptyLayout });
    this.#complete = false;
    this.#syncing = true;
    this.#publish();
  }

  /** The Home's list: what it sent, and what its answers to commands are ahead of that with. */
  #homeList() {
    const base = this.#receiver.rows as ReadonlyMap<TabId, Tab>;
    const streamLayout = this.#receiver.meta?.layout ?? emptyLayout;
    if (this.#ahead && this.#ahead.layout.revision <= streamLayout.revision) this.#ahead = null;
    const authoritativeLayout = this.#ahead?.layout ?? streamLayout;
    const authoritativeRows = new Map(base);
    if (this.#ahead) {
      const members = new Set(tabLayoutIds(authoritativeLayout));
      for (const id of tabLayoutIds(streamLayout))
        if (!members.has(id)) authoritativeRows.delete(id);
      for (const [id, tab] of this.#ahead.rows) {
        const held = base.get(id);
        if (members.has(id) && (!held || (held.generation ?? 1) < (tab.generation ?? 1)))
          authoritativeRows.set(id, tab);
      }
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
    return { rows: authoritativeRows, layout: authoritativeLayout, complete: this.#complete };
  }

  #publish(): void {
    const home = this.#homeList();
    const streamLayout = this.#receiver.meta?.layout ?? emptyLayout;
    // A phone lays its own tabs over that list. What is under way here goes on top of either.
    const { rows: authoritativeRows, layout: authoritativeLayout } =
      this.deviceTabs?.overlay(home, this.#rows) ?? home;

    // Reconcile local provisional overlay against authoritative Host state.
    for (const [tabId, entry] of this.#localTabs) {
      if (
        entry.restoreRevision !== undefined
          ? entry.restoreRevision !== authoritativeLayout.revision
          : authoritativeRows.has(tabId)
      )
        this.#localTabs.delete(tabId);
    }
    for (const [tabId, { generation }] of this.#localClosed)
      if (tabReopenedSince(authoritativeRows.get(tabId)?.generation ?? 1, generation))
        this.#localClosed.delete(tabId);
    if (this.#complete && this.#localClosed.size) {
      const members = new Set(tabLayoutIds(authoritativeLayout));
      for (const [tabId, { revision }] of this.#localClosed) {
        if (
          streamLayout.revision > revision &&
          !members.has(tabId) &&
          !authoritativeRows.has(tabId)
        )
          this.#localClosed.delete(tabId);
      }
    }
    for (const [tabId, patch] of this.#localPatches) {
      const authRow = authoritativeRows.get(tabId);
      if (!authRow) {
        if (!this.#localTabs.has(tabId)) this.#localPatches.delete(tabId);
        continue;
      }
      // Opened again since, it is another page than the one these are of.
      const drawn = this.#rows.get(tabId);
      if (drawn && tabReopenedSince(authRow.generation ?? 1, drawn.generation ?? 1)) {
        this.#localPatches.delete(tabId);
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
          tabLayoutIds(authoritativeLayout).some((id) => this.#localClosed.has(id)));
      const provisionalGroups = new Map<TabId, Tab["groupId"]>();
      if (needsLayoutOverlay) {
        let items: TabLayout["items"][number][] = [];
        for (const item of authoritativeLayout.items) {
          if (item.kind === "tab") {
            if (!this.#localClosed.has(item.tabId)) items.push(item);
          } else {
            const tabIds = item.group.tabIds.filter((id) => !this.#localClosed.has(id));
            if (tabIds.length) items.push({ kind: "group", group: { ...item.group, tabIds } });
          }
        }
        const present = new Set(tabLayoutIds({ items }));
        for (const [tabId, entry] of this.#localTabs) {
          if (this.#localClosed.has(tabId)) continue;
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
        const candidate = patchedTab(current, patch);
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
    const status =
      this.#complete !== this.#status.complete || this.#syncing !== this.#status.syncing;
    this.#status = { complete: this.#complete, syncing: this.#syncing };
    if (structural || touched.length || status) this.#revision++;
    for (const id of touched) for (const listener of this.#tabs.get(id) ?? []) listener();
    if (structural) for (const listener of this.#structure) listener();
    if (structural || touched.length || status) for (const listener of this.#listeners) listener();
    this.deviceTabs?.published();
  }
  #status = { complete: false, syncing: true };
  #revision = 0;
  /** Counts every published change, for views that derive from many rows at once. */
  get revision(): number {
    return this.#revision;
  }
}
