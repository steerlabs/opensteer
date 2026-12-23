import {
  tabGroupOf,
  tabLayoutIds,
  withTab,
  withoutTabs,
  withTabAfter,
  type ClosedPosition,
  type DeviceId,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import type { TabBootstrap } from "@opensteer/protocol";
import { DeviceTabs, type SavedTabs } from "./device-tabs.js";
import type { TabsReadModel } from "./tabs-contract.js";
import { tabStrip, type TabStrip } from "./tab-strip.js";

type Listener = () => void;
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
 * The person's tab catalog on this device: the Host's inventory, read whole once and then only
 * where it changed. A command's answer may run ahead of the inventory; it shows only while its
 * layout is newer than the inventory's, so a late answer can never put back a closed tab.
 *
 * Local device browser actions project at 0 ms through a provisional overlay
 * (`upsertLocalTab`, `patchLocalTab`, `markLocalClosed`) without mutating the
 * authoritative Host `layout.revision`, and cleanly merge/clear as Host confirms.
 */
export class TabStore implements TabsReadModel {
  /**
   * The Host's inventory as last read, or null until one was. A read may tell only what changed
   * since the one before, so nothing but a read ever changes these: an answer to a command, what
   * this phone kept, and what is under way here are all laid over them.
   */
  #hostRows: ReadonlyMap<TabId, Tab> | null = null;
  /** What this phone kept of them, shown until the Host's own are read. */
  #savedRows: ReadonlyMap<TabId, Tab> = new Map();
  #hostLayout: TabLayout = emptyLayout;
  #ahead: { layout: TabLayout; rows: Map<TabId, Tab> } | null = null;
  #authoritativeRows: ReadonlyMap<TabId, Tab> = new Map();
  readonly #localTabs = new Map<TabId, LocalTabEntry>();
  readonly #localPatches = new Map<TabId, LocalTabPatch>();
  /** A missing row only confirms a local close after the layout advances or the RPC acknowledges it. */
  readonly #localClosed = new Map<TabId, number>();
  readonly #replacements = new Map<TabId, TabId>();
  /**
   * What answers to commands said of rows: a row, or that it closed. Each is shown in place of the
   * Host's until the rows are read again.
   */
  readonly #syncedRows = new Map<TabId, { base: Tab | undefined; tab: Tab | undefined }>();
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
    if (!this.#hostRows) this.#savedRows = new Map(saved.tabs.map((tab) => [tab.tabId, tab]));
    // Any layout the Home sends is newer than revision 0.
    if (!this.#hostLayout.revision) this.#hostLayout = { revision: 0, items: saved.layout.items };
    this.#publish();
  }

  get #baseRows(): ReadonlyMap<TabId, Tab> {
    return this.#hostRows ?? this.#savedRows;
  }
  /** A row read again unchanged stays the very row it was: nothing drawn from it is drawn again. */
  #setHostRows(rows: Iterable<Tab>): void {
    const base = this.#baseRows;
    const next = new Map<TabId, Tab>();
    for (const tab of rows) {
      const held = base.get(tab.tabId);
      next.set(tab.tabId, held && sameTabFields(held, tab) ? held : tab);
    }
    this.#hostRows = next;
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
   * the Host's inventory or a command's answer confirms `tab.tabId`.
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
      this.#localTabs.set(tabId, {
        ...provisional,
        tab: { ...provisional.tab, ...patch },
      });
    }
    this.#rows.set(tabId, nextTab);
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
    this.#localClosed.set(tabId, this.#layout.revision);
    return true;
  }

  /** Apply a partial sync atomically, preserving every untouched row and any newer layout. */
  applyLocalSync(
    effect: TabCommandEffect & { closeTabIds: readonly TabId[] },
    acknowledged: readonly TabId[] = [],
  ): void {
    const current = effect.layout.revision >= this.#layout.revision;
    const members = new Set(tabLayoutIds(effect.layout));
    if (current) {
      if (effect.layout.revision > this.#layout.revision)
        this.#ahead = { layout: effect.layout, rows: this.#ahead?.rows ?? new Map() };
      for (const tab of effect.tabs ?? []) {
        if (!members.has(tab.tabId)) continue;
        const base = this.#baseRows.get(tab.tabId);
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
    this.#acknowledgeClosed(acknowledged, effect.layout);
    this.#publish();
  }

  /** The Host closed these: its own list says so from here on, and says it if one opens again. */
  #acknowledgeClosed(tabIds: readonly TabId[], layout: TabLayout): void {
    if (!this.#localClosed.size) return;
    const members = new Set(tabLayoutIds(layout));
    for (const id of tabIds) {
      const barrier = this.#localClosed.get(id);
      if (barrier !== undefined && barrier <= layout.revision && !members.has(id))
        this.#localClosed.delete(id);
    }
  }

  /** Clears a pending local-close mask (for example when a non-Guest tab is reopened). */
  clearLocalClosed(tabId: TabId): void {
    if (this.#localClosed.delete(tabId)) this.#publish();
  }

  /** The Host's whole inventory, rows and layout of one read. */
  seed({ complete, layout, tabs }: TabBootstrap): void {
    this.#ahead = null;
    this.#hostLayout = layout;
    this.replaceRows(tabs, complete);
  }

  /** As `seed`, unless something newer is already shown. */
  replaceCurrent(snapshot: TabBootstrap): boolean {
    if (snapshot.layout.revision < this.#layout.revision) return false;
    this.#hostLayout = snapshot.layout;
    this.replaceRows(snapshot.tabs, snapshot.complete);
    return true;
  }

  /**
   * A read of the tab rows alone. They are paired with the layout the Host itself sent, never with
   * a command's answer running ahead of it: that answer stays shown until a layout at least as new
   * confirms it, so rows read before a tab opened cannot take that tab away.
   */
  replaceRows(tabs: readonly Tab[], complete: boolean): void {
    this.#setHostRows(tabs);
    this.#syncedRows.clear();
    this.#complete = complete;
    this.#syncing = !complete;
    this.#publish();
  }

  /** The rows that changed since the ones held, and the tabs now gone. Every other row stands. */
  changeRows(changed: readonly Tab[], removed: readonly string[], complete: boolean): void {
    const rows = new Map(this.#hostRows ?? []);
    for (const tabId of removed) rows.delete(tabId as TabId);
    for (const tab of changed) rows.set(tab.tabId, tab);
    this.replaceRows([...rows.values()], complete);
  }

  /**
   * A read of the layout alone, judged against the last one read. It confirms the layout a command
   * answered with; what that answer said of the rows stands until they are read too.
   */
  replaceLayout(layout: TabLayout): boolean {
    if (layout.revision < this.#hostLayout.revision) return false;
    const rows = this.#baseRows;
    const shown = this.#authoritativeRows;
    for (const [id, tab] of shown)
      if (rows.get(id) !== tab) this.#syncedRows.set(id, { base: rows.get(id), tab });
    for (const [id, base] of rows)
      if (!shown.has(id)) this.#syncedRows.set(id, { base, tab: undefined });
    this.#hostLayout = layout;
    this.#publish();
    return true;
  }

  /**
   * The Host has moved past the rows held, and a read of the change is on its way. Whoever asks now
   * whether a tab is gone hears that it is not known. Nobody is told: nothing on screen changes
   * until that read lands, which everyone hears of.
   */
  markInventoryStale(): void {
    this.#complete = false;
    this.#syncing = true;
    this.#status = { complete: false, syncing: true };
  }

  /**
   * Applies a command's committed layout and returned tabs when they are newer
   * than what the inventory has shown. Anything at or below the shown revision is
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
    const masked = this.#localClosed.size;
    this.#acknowledgeClosed(effect.closed ?? [], effect.layout);
    if (newer || masked !== this.#localClosed.size || this.deviceTabs?.changed) this.#publish();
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
    this.#hostRows = null;
    this.#savedRows = new Map();
    this.#hostLayout = emptyLayout;
    this.#complete = false;
    this.#syncing = true;
    this.#publish();
  }

  /** The Home's list: what it sent, and what its answers to commands are ahead of that with. */
  #homeList() {
    const base = this.#baseRows;
    const hostLayout = this.#hostLayout;
    if (this.#ahead && this.#ahead.layout.revision <= hostLayout.revision) this.#ahead = null;
    const authoritativeLayout = this.#ahead?.layout ?? hostLayout;
    const authoritativeRows = new Map(base);
    if (this.#ahead) {
      const members = new Set(tabLayoutIds(authoritativeLayout));
      for (const id of tabLayoutIds(hostLayout)) if (!members.has(id)) authoritativeRows.delete(id);
      for (const [id, tab] of this.#ahead.rows) {
        const held = base.get(id);
        if (members.has(id) && (!held || (held.generation ?? 1) < (tab.generation ?? 1)))
          authoritativeRows.set(id, tab);
      }
    }
    if (this.#syncedRows.size) {
      const members = new Set(tabLayoutIds(authoritativeLayout));
      for (const [id, synced] of this.#syncedRows) {
        const { tab } = synced;
        if (base.get(id) !== synced.base || members.has(id) !== (tab !== undefined))
          this.#syncedRows.delete(id);
        else if (tab) authoritativeRows.set(id, tab);
        else authoritativeRows.delete(id);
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
    const hostLayout = this.#hostLayout;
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
    if (this.#complete && this.#localClosed.size) {
      const members = new Set(tabLayoutIds(authoritativeLayout));
      for (const [tabId, barrier] of this.#localClosed) {
        if (hostLayout.revision > barrier && !members.has(tabId) && !authoritativeRows.has(tabId))
          this.#localClosed.delete(tabId);
      }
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
    // Selectors need a new map to see a change.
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
