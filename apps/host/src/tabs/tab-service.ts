import type { OpensteerStore } from "@opensteer/database";
import { PluginStore, requireSelfDeviceId } from "@opensteer/database";
import { normalizeToolError } from "@opensteer/agent-tools";
import {
  hiddenTarget,
  hiddenTargetMessage,
  OpensteerError,
  TabIdSchema,
  TabSchema,
  DeviceTabTargetSchema,
  deriveBrowserSecurityState,
  type BrowserNavigationError,
  type BrowserProfileId,
  type BrowserTabResidency,
  type DeviceId,
  type RunnerId,
  type Tab,
  type TabGroup,
  type TabGroupId,
  type TabId,
  type TabLayout,
  type ClosedPosition,
  type TabTarget,
  type UserId,
  type WindowId,
  type WorkOwner,
  type WorkOwnerKey,
  pinnedTabIds,
  refused,
  tabGroupOf,
  tabHolder,
  tabLayoutIds,
  tabOpenedBy,
  tabWorkOwner,
  workOwnerKey,
} from "@opensteer/core";
import {
  TabCloseInputSchema,
  TabGroupUpdateInputSchema,
  TabListInputSchema,
  PersonTabOrganizeInputSchema,
  TabRegisterLocalInputSchema,
  TabSyncLocalInputSchema,
  type TabBootstrap,
  type TabCloseResult,
  type TabCommand,
  type TabCommandResult,
  type TabGroupUpdateInput,
  type TabListInput,
  type TabListResult,
  type TabLocalSyncResult,
  type TabOrganizeInput,
  type TabOrganizeResult,
  type TabRegisterLocalInput,
  type TabSyncLocalInput,
  type TabViewer,
} from "@opensteer/protocol";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { outsideName } from "@opensteer/shared/outsideName";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  TabStore,
  isGuestPageTab,
  storablePageUrl,
  tabMutationMeta,
  type TabAuthorization,
  type TabDatabase,
  type TabRecord,
  type TabWrite,
} from "@opensteer/database";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import { isBrowserNotOpened } from "../browser/browser-not-opened.js";
import { keptPins, pinnedTabRefusal } from "./pinned-tabs.js";
import type {
  PluginTabPort,
  PageTabsPort,
  BrowserBindingTabActor,
  NativeTabTargetsPort,
  DeviceNativeTabTargetsPort,
  DeviceNativeTargetAcquired,
  NativeTabTargetState,
  PageAgentBinding,
  TabActor,
  TabServicePort,
} from "./ports.js";

/** A last admission, run in the transaction that makes the change (an approved proposal's). */
type TabReadmit = (transaction: TabDatabase) => Promise<void>;

export interface TabComputerFact {
  readonly name: string;
  readonly connected: boolean;
  readonly removed: boolean;
  readonly selfRunnerId?: RunnerId | null | undefined;
}
type TabReadCheck = ((row: TabRecord) => Promise<boolean>) & {
  readonly admittedOwner?: UserId | undefined;
};

export interface TabServiceOptions {
  store: TabStore;
  devices: Pick<OpensteerStore, "requireSelfDeviceId" | "requireDeviceSelfRunnerId">;
  nativeTargets: NativeTabTargetsPort;
  deviceNativeTargets?: DeviceNativeTabTargetsPort;
  pages: PageTabsPort;
  /** A plugin's page as a tab shows it: its name and whether it serves now; null when it has none. */
  plugins: PluginTabPort;
  computer(ownerId: UserId, computerId: DeviceId, database: TabDatabase): Promise<TabComputerFact>;
  /** Metadata reach includes offline computers; this must not depend on runtime connectivity. */
  canRead(actor: TabActor, row: TabRecord, database: TabDatabase): Promise<boolean>;
  readAuthority?(actor: TabActor, database: TabDatabase): Promise<TabReadCheck>;
  writeAuthority?(
    actor: TabActor,
    database: TabDatabase,
  ): Promise<{
    canRead: TabReadCheck;
    authorize(target: TabTarget | TabWrite): Promise<void>;
  }>;
  computers?(
    ownerId: UserId,
    ids: DeviceId[],
    database: TabDatabase,
    admittedOwner?: UserId,
  ): Promise<Map<DeviceId, TabComputerFact>>;
  /** Of the work named, what this actor may see as a tab's user: tasks and connected agents. */
  readableWork(
    actor: TabActor,
    owners: readonly WorkOwner[],
    database: TabDatabase,
  ): Promise<ReadonlySet<WorkOwnerKey>>;
  /** Rechecks the Run/connection and current grants. Called again inside membership commits. */
  authorize(actor: TabActor, target: TabTarget | TabWrite, database: TabDatabase): Promise<void>;
  authorizeMembership(actor: TabActor, database: TabDatabase): Promise<void>;
  /** The affected tabs work for a selected connection may not change; empty for everyone else. */
  deniedRows?(
    actor: TabActor,
    rows: readonly TabRecord[],
    database: TabDatabase,
  ): Promise<ReadonlySet<TabId>>;
  onError(error: unknown): void;
  /** A tab closed, by whoever closed it: nothing may go on naming it as a place work is in. */
  closed?(ownerId: UserId, tabId: TabId): void;
}
function owner(actor: TabActor): UserId {
  if (actor.kind === "browser-binding") return actor.authority.ownerId;
  return actor.kind === "person"
    ? actor.ownerId
    : actor.kind === "run"
      ? actor.claims.requestedBy
      : actor.caller.userId;
}
function notFound(): never {
  throw hiddenTarget("Tab not found.", "not_found");
}
const changed = () =>
  new OpensteerError({
    code: "conflict",
    message: "The tab changed while opening its viewer.",
  });
function conflict(): never {
  throw changed();
}
function operationKey(actor: TabActor, key: string): string {
  return createHash("sha256")
    .update(
      canonicalJson([
        actor.kind,
        actor.kind === "run"
          ? [actor.claims.runId, actor.claims.bindingGeneration]
          : actor.kind === "connection"
            ? actor.caller.connectionId
            : actor.kind === "browser-binding"
              ? actor.authority.agentBindingId
              : actor.ownerId,
        key,
      ]),
    )
    .digest("hex");
}
const cursorSchema = z.strictObject({
  version: z.literal(1),
  filters: z.string(),
  after: z.string(),
});

function layoutGroupMap(layout: TabLayout): Map<TabId, TabGroupId | null> {
  const groups = new Map<TabId, TabGroupId | null>();
  for (const item of layout.items) {
    if (item.kind === "tab") groups.set(item.tabId, null);
    else for (const tabId of item.group.tabIds) groups.set(tabId, item.group.groupId);
  }
  return groups;
}

function maskVisibleLayout(layout: TabLayout, visible: ReadonlySet<TabId>): TabLayout {
  const hiddenGroups = new Set(
    layout.items.flatMap((item) =>
      item.kind === "group" && item.group.tabIds.some((id) => !visible.has(id))
        ? [item.group.groupId]
        : [],
    ),
  );
  return {
    revision: layout.revision,
    items: layout.items.flatMap<TabLayout["items"][number]>((item) =>
      item.kind === "tab"
        ? visible.has(item.tabId)
          ? [item]
          : []
        : hiddenGroups.has(item.group.groupId)
          ? item.group.tabIds
              .filter((id) => visible.has(id))
              .map((tabId) => ({ kind: "tab" as const, tabId }))
          : [item],
    ),
  };
}

interface OwnerTabCatalog {
  rows: Map<TabId, Tab>;
  /** Tracks the catalog.version at which each row was last projected/installed. */
  rowVersions: Map<TabId, number>;
  layout: TabLayout;
  windowIds: Map<TabId, WindowId>;
  complete: boolean;
  /** null = full reload needed; otherwise maps dirty TabId -> catalog.version when invalidated. */
  dirty: Map<TabId, number> | null;
  version: number;
  projectedVersion: number;
  /** Bumped on every structural layout update so concurrent activations cannot write stale groupIds. */
  structureEpoch: number;
  pending?: Promise<void>;
}

const guestTombstoneTtlMs = 7 * 24 * 60 * 60 * 1000;
const guestTombstoneMaxEntries = 4_096;

interface LocalTabRuntimeMeta {
  readonly pendingUrl?: string | null | undefined;
  readonly progress?: number | null | undefined;
  readonly navigationError?: BrowserNavigationError | null | undefined;
  readonly residency?: BrowserTabResidency | undefined;
}

function sameNavigationError(
  a: BrowserNavigationError | null | undefined,
  b: BrowserNavigationError | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind && a.code === b.code && a.failedUrl === b.failedUrl && a.detail === b.detail
  );
}

function sameLocalTabMeta(
  a: LocalTabRuntimeMeta | undefined,
  b: LocalTabRuntimeMeta | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pendingUrl === b.pendingUrl &&
    a.progress === b.progress &&
    a.residency === b.residency &&
    sameNavigationError(a.navigationError, b.navigationError)
  );
}

function isActiveLocalResidency(residency: BrowserTabResidency | undefined): boolean {
  return residency === "starting" || residency === "live" || residency === "retained";
}

function buildLocalTabMeta(entry: TabSyncLocalInput["tabs"][number]): LocalTabRuntimeMeta | null {
  if (
    entry.pendingUrl === undefined &&
    entry.progress === undefined &&
    entry.navigationError === undefined &&
    entry.residency === undefined
  ) {
    return null;
  }
  return {
    ...(entry.pendingUrl !== undefined ? { pendingUrl: entry.pendingUrl } : {}),
    ...(entry.progress !== undefined ? { progress: entry.progress } : {}),
    ...(entry.navigationError !== undefined ? { navigationError: entry.navigationError } : {}),
    ...(entry.residency !== undefined ? { residency: entry.residency } : {}),
  };
}

export class TabService implements TabServicePort {
  readonly #stopAcquired: () => void;
  readonly options: TabServiceOptions;
  readonly #catalogs = new Map<UserId, OwnerTabCatalog>();
  /**
   * Opaque ID-only in-memory tombstones for closed Guest page tabs.
   * Holds ZERO URL, title, profile, or browsing data; prevents offline device sync
   * from resurrecting a Guest tab that was hard-deleted while its device was offline.
   */
  readonly #closedGuestTabIds = new Map<TabId, number>();
  /** Transient local-device navigation metadata (in-memory only; never persisted for Guests). */
  readonly #localTabMeta = new Map<
    TabId,
    LocalTabRuntimeMeta & { ownerId: UserId; profileId: BrowserProfileId | null }
  >();

  removeProfileTabs(profileId: BrowserProfileId): void {
    for (const [id, meta] of this.#localTabMeta)
      if (meta.profileId === profileId) this.#localTabMeta.delete(id);
  }

  recordClosedGuestTab(tabId: TabId): void {
    this.#localTabMeta.delete(tabId);
    const now = Date.now();
    this.#pruneGuestTombstones(now);
    this.#closedGuestTabIds.delete(tabId);
    this.#closedGuestTabIds.set(tabId, now);
    while (this.#closedGuestTabIds.size > guestTombstoneMaxEntries) {
      const oldest = this.#closedGuestTabIds.keys().next().value;
      if (oldest === undefined) break;
      this.#closedGuestTabIds.delete(oldest);
    }
  }

  isGuestTabTombstoned(tabId: TabId): boolean {
    const recordedAt = this.#closedGuestTabIds.get(tabId);
    if (recordedAt === undefined) return false;
    if (Date.now() - recordedAt > guestTombstoneTtlMs) {
      this.#closedGuestTabIds.delete(tabId);
      return false;
    }
    return true;
  }

  acknowledgeClosedGuestTabs(tabIds: readonly TabId[]): void {
    for (const tabId of tabIds) this.#closedGuestTabIds.delete(tabId);
  }

  #pruneGuestTombstones(now = Date.now()): void {
    // Entries are inserted in chronological order (delete-then-set), so stop at the first live entry.
    for (const [tabId, recordedAt] of this.#closedGuestTabIds) {
      if (now - recordedAt <= guestTombstoneTtlMs) break;
      this.#closedGuestTabIds.delete(tabId);
    }
  }

  async acquired(target: DeviceNativeTargetAcquired): Promise<TabId> {
    if (target.ownerId !== target.runClaims.requestedBy) notFound();
    const intent =
      target.kind === "phone"
        ? { kind: "phone" as const, computerId: target.computerId }
        : { kind: "window" as const, computerId: target.computerId, windowId: target.windowId };
    try {
      const opened = await this.open(
        { kind: "run", claims: target.runClaims },
        intent,
        target.key,
        target.membershipRevision,
      );
      return opened.tab.tabId;
    } catch (error) {
      if (error instanceof OpensteerError && error.code === "conflict") {
        const existing = await this.options.store.singleton(target.ownerId, intent);
        if (existing?.closedAt) return existing.id;
      }
      throw error;
    }
  }
  constructor(options: TabServiceOptions) {
    this.options = options;
    this.#stopAcquired = options.nativeTargets.onTargetAcquired(
      async (target) =>
        this.acquired({
          ...target,
          computerId: await options.devices.requireSelfDeviceId(target.computerId),
        }),
      async (ownerId) => this.#layoutRevision(ownerId),
    );
  }
  changed(ownerId?: UserId, tabIds?: readonly TabId[]): void {
    for (const [id, catalog] of this.#catalogs) {
      if (ownerId && id !== ownerId) continue;
      if (!tabIds) {
        catalog.dirty = null;
        catalog.version += 1;
      } else if (tabIds.length) {
        catalog.version += 1;
        if (catalog.dirty) for (const tabId of tabIds) catalog.dirty.set(tabId, catalog.version);
      }
    }
  }
  pluginsChanged(pluginIds: readonly string[]): void {
    for (const [ownerId, catalog] of this.#catalogs) {
      const ids = [...catalog.rows.values()].flatMap((tab) =>
        tab.kind === "plugin" && (!pluginIds.length || pluginIds.includes(tab.pluginId!))
          ? [tab.tabId]
          : [],
      );
      if (ids.length) this.changed(ownerId, ids);
    }
  }
  windowChanged(ownerId: UserId, windowId: WindowId): void {
    const catalog = this.#catalogs.get(ownerId);
    if (!catalog) return;
    const ids = [...catalog.windowIds.entries()].flatMap(([tabId, id]) =>
      id === windowId ? [tabId] : [],
    );
    if (ids.length) this.changed(ownerId, ids);
    else if (catalog.pending) this.changed(ownerId);
  }
  dispose(): void {
    this.#stopAcquired();
    this.#catalogs.clear();
    this.#closedGuestTabIds.clear();
    this.#localTabMeta.clear();
  }
  async #layoutRevision(ownerId: UserId): Promise<number> {
    if (typeof this.options.store.resourceLayout === "function") {
      return (
        await this.options.store.resourceLayout(this.options.store.database, ownerId, {
          after: 0,
          limit: 1,
        })
      ).revision;
    }
    return (await this.options.store.snapshot(ownerId)).layout.revision;
  }
  #registerWindowBeforeProjection(ownerId: UserId, row: TabRecord): void {
    if (row.kind !== "window" || !row.windowId) return;
    const catalog = this.#catalogs.get(ownerId);
    if (catalog && !catalog.pending && catalog.projectedVersion > 0 && catalog.dirty !== null) {
      catalog.windowIds.set(row.id, row.windowId);
    }
  }
  #applyCatalogMutation(
    ownerId: UserId,
    nextLayout: TabLayout,
    updatedTabs?: readonly Tab[],
    updatedWindowIds?: ReadonlyMap<TabId, WindowId>,
    baseVersion?: number,
  ): void {
    const catalog = this.#catalogs.get(ownerId);
    if (!catalog) return;
    if (
      catalog.pending ||
      catalog.projectedVersion === 0 ||
      catalog.dirty === null ||
      !catalog.complete
    ) {
      this.changed(ownerId);
      return;
    }
    if (nextLayout.revision < catalog.layout.revision) return;
    const updatedById = new Map(updatedTabs?.map((tab) => [tab.tabId, tab]) ?? []);
    const nextOrder = tabLayoutIds(nextLayout);
    const nextGroupByTab = layoutGroupMap(nextLayout);
    const nextRows = new Map<TabId, Tab>();
    const nextRowVersions = new Map<TabId, number>();
    for (const tabId of nextOrder) {
      const existing = catalog.rows.get(tabId);
      const projected = updatedById.get(tabId);
      const rowVersion = catalog.rowVersions.get(tabId) ?? 0;
      const dirtyVersion = catalog.dirty.get(tabId) ?? 0;
      const useProjected =
        projected !== undefined &&
        (!existing ||
          (baseVersion !== undefined &&
            catalog.projectedVersion <= baseVersion &&
            rowVersion <= baseVersion &&
            dirtyVersion <= baseVersion));
      const chosen = useProjected ? projected : existing;
      if (!chosen) {
        this.changed(ownerId);
        return;
      }
      const groupId = nextGroupByTab.get(tabId) ?? null;
      nextRows.set(tabId, chosen.groupId === groupId ? chosen : { ...chosen, groupId });
      nextRowVersions.set(tabId, useProjected ? (baseVersion ?? catalog.version) : rowVersion);
    }
    catalog.rows = nextRows;
    catalog.rowVersions = nextRowVersions;
    catalog.layout = structuredClone(nextLayout);
    catalog.structureEpoch += 1;
    for (const tabId of catalog.windowIds.keys()) {
      if (!nextRows.has(tabId)) catalog.windowIds.delete(tabId);
    }
    if (updatedWindowIds) {
      for (const [tabId, windowId] of updatedWindowIds) {
        if (nextRows.has(tabId)) catalog.windowIds.set(tabId, windowId);
      }
    }
    for (const [tabId, dirtyAt] of catalog.dirty) {
      if (!nextRows.has(tabId)) {
        catalog.dirty.delete(tabId);
      } else if (
        updatedById.has(tabId) &&
        baseVersion !== undefined &&
        catalog.projectedVersion <= baseVersion &&
        (catalog.rowVersions.get(tabId) ?? 0) <= baseVersion &&
        dirtyAt <= baseVersion
      ) {
        catalog.dirty.delete(tabId);
      }
    }
  }
  async #catalog(ownerId: UserId) {
    let catalog = this.#catalogs.get(ownerId);
    if (!catalog) {
      catalog = {
        rows: new Map(),
        rowVersions: new Map(),
        layout: { revision: 0, items: [] },
        windowIds: new Map(),
        complete: true,
        dirty: null,
        version: 1,
        projectedVersion: 0,
        structureEpoch: 0,
      };
      this.#catalogs.set(ownerId, catalog);
    }
    const current = catalog;
    const targetVersion = current.version;
    while (current.projectedVersion < targetVersion) {
      current.pending ??= this.#refreshCatalog(ownerId, current).finally(() => {
        delete current.pending;
      });
      await current.pending;
    }
    return { rows: current.rows, layout: current.layout };
  }
  async #refreshCatalog(ownerId: UserId, current: OwnerTabCatalog): Promise<void> {
    const passVersion = current.version;
    const ids = current.dirty;
    const previousRows = current.rows;
    current.dirty = new Map();
    try {
      if (ids === null) {
        const projected = await this.#snapshotProject(
          { kind: "person", ownerId },
          this.options.store.database,
        );
        current.rows = new Map(projected.tabs.map((tab) => [tab.tabId, tab]));
        current.rowVersions = new Map(projected.tabs.map((tab) => [tab.tabId, passVersion]));
        current.layout = projected.layout;
        current.windowIds = projected.windowIds;
        current.complete = projected.complete;
        current.structureEpoch += 1;
      } else if (ids.size) {
        const tabIds = [...ids.keys()];
        const rows = await this.options.store.rows(ownerId, tabIds);
        if (rows.length !== tabIds.length || rows.some((row) => !current.rows.has(row.id))) {
          const projected = await this.#snapshotProject(
            { kind: "person", ownerId },
            this.options.store.database,
          );
          current.rows = new Map(projected.tabs.map((tab) => [tab.tabId, tab]));
          current.rowVersions = new Map(projected.tabs.map((tab) => [tab.tabId, passVersion]));
          current.layout = projected.layout;
          current.windowIds = projected.windowIds;
          current.complete = projected.complete;
          current.structureEpoch += 1;
        } else {
          const projected = await this.#projectRows(
            { kind: "person", ownerId },
            rows,
            current.layout,
            this.options.store.database,
            current.rows,
          );
          for (const id of tabIds) {
            if (!projected.tabs.some((tab) => tab.tabId === id)) {
              current.rows.delete(id);
              current.rowVersions.delete(id);
              current.windowIds.delete(id);
              this.#localTabMeta.delete(id);
              current.complete = false;
            }
          }
          for (const tab of projected.tabs) {
            current.rows.set(tab.tabId, tab);
            current.rowVersions.set(tab.tabId, passVersion);
          }
          for (const [id, windowId] of projected.windowIds) current.windowIds.set(id, windowId);
        }
      }
      // A full projection can follow a profile removal or a close on a different device.
      // A newer invalidation has its own projection coming and may already have installed metadata.
      if (current.rows !== previousRows && current.version === passVersion) {
        for (const [id, meta] of this.#localTabMeta)
          if (meta.ownerId === ownerId && !current.rows.has(id)) this.#localTabMeta.delete(id);
      }
      current.projectedVersion = passVersion;
    } catch (error) {
      current.dirty = null;
      throw error;
    }
  }

  /** The same ordered projection feeds resource reads and RPCs. */
  async project(
    actor: TabActor,
    database = this.options.store.database,
  ): Promise<{ tabs: Tab[]; layout: TabLayout }> {
    if (actor.kind === "person" && database === this.options.store.database) {
      await this.options.authorizeMembership(actor, database);
      const { rows, layout } = await this.#catalog(actor.ownerId);
      return {
        tabs: [...rows.values()],
        layout,
      };
    }
    const { tabs, layout } = await this.#snapshotProject(actor, database);
    return { tabs, layout };
  }
  async #snapshotProject(
    actor: TabActor,
    database: TabDatabase,
  ): Promise<{
    tabs: Tab[];
    layout: TabLayout;
    windowIds: Map<TabId, WindowId>;
    complete: boolean;
  }> {
    const ownerId = owner(actor),
      { rows, layout } = await this.options.store.snapshot(ownerId, database, false);
    return this.#projectRows(actor, rows, layout, database);
  }
  async #projectVisibleLayout(
    actor: TabActor,
    layout: TabLayout,
    database: TabDatabase,
  ): Promise<TabLayout> {
    if (actor.kind === "person") return layout;
    const ownerId = owner(actor);
    const ids = tabLayoutIds(layout);
    const rows = ids.length ? await this.options.store.rows(ownerId, ids) : [];
    const canRead = this.options.readAuthority
      ? await this.options.readAuthority(actor, database)
      : (row: TabRecord) => this.options.canRead(actor, row, database);
    const visible = new Set(
      (await Promise.all(rows.map(async (row) => ((await canRead(row)) ? row.id : null)))).filter(
        (id): id is TabId => id !== null,
      ),
    );
    return maskVisibleLayout(layout, visible);
  }
  async #groupIdForTab(
    actor: TabActor,
    tabId: TabId,
    layout: TabLayout,
    database: TabDatabase,
  ): Promise<TabGroupId | null> {
    const groupId = tabGroupOf(layout, tabId);
    if (!groupId) return null;
    if (actor.kind === "person") return groupId;
    const groupItem = layout.items.find(
      (item) => item.kind === "group" && item.group.groupId === groupId,
    );
    if (groupItem?.kind !== "group") return null;
    const siblings = await this.options.store.rows(owner(actor), groupItem.group.tabIds);
    if (siblings.length !== groupItem.group.tabIds.length) return null;
    const canRead = this.options.readAuthority
      ? await this.options.readAuthority(actor, database)
      : (row: TabRecord) => this.options.canRead(actor, row, database);
    const allowed = await Promise.all(siblings.map((sibling) => canRead(sibling)));
    return allowed.every(Boolean) ? groupId : null;
  }
  async #singleTabGroupId(
    ownerId: UserId,
    tabId: TabId,
    database: TabDatabase,
  ): Promise<TabGroupId | null> {
    const catalog = this.#catalogs.get(ownerId);
    if (
      catalog &&
      !catalog.pending &&
      catalog.projectedVersion > 0 &&
      catalog.dirty !== null &&
      catalog.rows.has(tabId)
    ) {
      return catalog.rows.get(tabId)!.groupId;
    }
    if (typeof this.options.store.resourceTabGroups === "function") {
      const groups = await this.options.store.resourceTabGroups(database, ownerId, [tabId]);
      return groups.get(tabId) ?? null;
    }
    const { layout } = await this.options.store.snapshot(ownerId, database, false);
    return tabGroupOf(layout, tabId);
  }
  async #projectRows(
    actor: TabActor,
    rows: TabRecord[],
    layout: TabLayout,
    database: TabDatabase,
    catalog?: ReadonlyMap<TabId, Pick<Tab, "groupId">>,
    admitted?: TabReadCheck,
  ): Promise<{
    tabs: Tab[];
    layout: TabLayout;
    windowIds: Map<TabId, WindowId>;
    complete: boolean;
  }> {
    const ownerId = owner(actor);
    const canRead: TabReadCheck =
      admitted ??
      (await this.options.readAuthority?.(actor, database)) ??
      ((row) => this.options.canRead(actor, row, database));
    const visible = new Set(
      (await Promise.all(rows.map(async (row) => ((await canRead(row)) ? row.id : null)))).filter(
        (id): id is TabId => id !== null,
      ),
    );
    const projected: TabLayout = catalog ? layout : maskVisibleLayout(layout, visible);
    const shown = rows.filter((row) => visible.has(row.id));
    const computerIds = [...new Set(shown.map((row) => row.computerId))];
    const computers = this.options.computers
      ? await this.options.computers(ownerId, computerIds, database, canRead.admittedOwner)
      : new Map(
          await Promise.all(
            computerIds.map(
              async (id) => [id, await this.options.computer(ownerId, id, database)] as const,
            ),
          ),
        );
    const profileIds = [...new Set(shown.flatMap((row) => (row.profileId ? [row.profileId] : [])))];
    const profiles = new Map(
      profileIds.length
        ? (
            await database
              .selectFrom("browserProfiles")
              .select(["id", "name", "archivedAt"])
              .where("ownerId", "=", ownerId)
              .where("id", "in", profileIds)
              .execute()
          ).map((profile) => [profile.id, profile])
        : [],
    );
    const pluginIds = [
      ...new Set(
        shown.flatMap((row) => {
          if (row.kind !== "plugin" || !row.pluginId) return [];
          const computer = computers.get(row.computerId);
          return computer && !computer.removed ? [row.pluginId] : [];
        }),
      ),
    ];
    const pluginPages = pluginIds.length
      ? await this.options.plugins.pages(ownerId, pluginIds, database)
      : undefined;
    const selfRunnerIds = new Map<DeviceId, RunnerId>();
    const needRunnerIds = [
      ...new Set(
        shown.flatMap((row) => {
          const computer = computers.get(row.computerId);
          if (!computer || computer.removed || !computer.connected) return [];
          const needsRunner =
            row.kind === "window" || (row.kind === "phone" && !this.options.deviceNativeTargets);
          if (!needsRunner) return [];
          if (computer.selfRunnerId) {
            selfRunnerIds.set(row.computerId, computer.selfRunnerId);
            return [];
          }
          return [row.computerId];
        }),
      ),
    ];
    await Promise.all(
      needRunnerIds.map(async (deviceId) => {
        selfRunnerIds.set(
          deviceId,
          await this.options.devices.requireDeviceSelfRunnerId(deviceId, database),
        );
      }),
    );
    const activeWindows = shown.flatMap((row) => {
      if (row.kind !== "window" || !row.windowId) return [];
      const computer = computers.get(row.computerId);
      if (!computer || computer.removed || !computer.connected) return [];
      const runnerId = selfRunnerIds.get(row.computerId);
      if (!runnerId) return [];
      return [{ tabId: row.id, computerId: runnerId, windowId: row.windowId, app: row.windowApp }];
    });
    const [pageStates, windowStates] = await Promise.all([
      this.options.pages.states
        ? this.options.pages.states(
            ownerId,
            shown.filter((row) => row.kind === "page"),
            database,
            profiles,
          )
        : undefined,
      activeWindows.length && this.options.nativeTargets.windowStates
        ? this.options.nativeTargets.windowStates(ownerId, activeWindows, database)
        : undefined,
    ]);
    const groupByTab = catalog ? undefined : layoutGroupMap(projected);
    let tabs = await Promise.all(
      shown.map(async (row) => {
        const tab = await this.#tab(actor, row, projected, database, {
          computer: computers.get(row.computerId)!,
          profile: row.profileId ? profiles.get(row.profileId)?.name : undefined,
          live:
            row.kind === "page"
              ? pageStates?.get(row.id)
              : row.kind === "window"
                ? windowStates?.get(row.id)
                : undefined,
          plugin:
            row.kind === "plugin" && row.pluginId ? pluginPages?.get(row.pluginId) : undefined,
          selfRunnerId: selfRunnerIds.get(row.computerId),
          groupId: catalog ? catalog.get(row.id)?.groupId : (groupByTab?.get(row.id) ?? null),
        });
        return tab;
      }),
    );
    const holders = new Map(
      tabs.flatMap((tab) =>
        tab.usedBy.map((holder) => {
          const work = tabWorkOwner(holder);
          return [workOwnerKey(work), work] as const;
        }),
      ),
    );
    const readable = holders.size
      ? await this.options.readableWork(actor, [...holders.values()], database)
      : new Set<WorkOwnerKey>();
    tabs = tabs.map((tab) => ({
      ...tab,
      usedBy: tab.usedBy
        .filter((holder) => readable.has(workOwnerKey(tabWorkOwner(holder))))
        .slice(0, 128),
    }));
    const windowIds = new Map(
      shown.flatMap((row) =>
        row.kind === "window" && row.windowId ? [[row.id, row.windowId] as const] : [],
      ),
    );
    return { tabs, layout: projected, windowIds, complete: visible.size === rows.length };
  }
  async #tab(
    actor: TabActor,
    row: TabRecord,
    layout: TabLayout,
    database: TabDatabase,
    facts: {
      computer: TabComputerFact;
      profile?: string | undefined;
      live?: NativeTabTargetState | undefined;
      plugin?: PluginTabPage | null | undefined;
      selfRunnerId?: RunnerId | undefined;
      groupId?: TabGroupId | null | undefined;
    },
  ): Promise<Tab> {
    const ownerId = owner(actor),
      computer = facts.computer;
    let live: NativeTabTargetState;
    let title = row.title;
    if (computer.removed)
      live = {
        state: "unavailable",
        unavailableCode: "computer-removed",
        unavailableReason: "This computer was removed.",
        usedBy: [],
      };
    else if (
      !computer.connected &&
      row.kind !== "plugin" &&
      !(row.kind === "page" && this.options.pages.hosted?.(row))
    )
      live = {
        state: "unavailable",
        unavailableCode: "computer-offline",
        unavailableReason: "This computer is offline.",
        usedBy: [],
      };
    else if (row.kind === "window")
      live =
        facts.live ??
        (await this.options.nativeTargets.windowState(
          ownerId,
          facts.selfRunnerId ??
            (await this.options.devices.requireDeviceSelfRunnerId(row.computerId, database)),
          row.windowId!,
          row.windowApp,
          database,
        ));
    else if (row.kind === "phone")
      live = this.options.deviceNativeTargets
        ? await this.options.deviceNativeTargets.phoneState(ownerId, row.computerId, database)
        : await this.options.nativeTargets.phoneState(
            ownerId,
            facts.selfRunnerId ??
              (await this.options.devices.requireDeviceSelfRunnerId(row.computerId, database)),
            database,
          );
    else if (row.kind === "page") {
      live = facts.live ?? (await this.options.pages.state(ownerId, row, database));
      const localMeta = this.#localTabMeta.get(row.id);
      if (
        live.state === "asleep" &&
        row.pageBinding === null &&
        localMeta?.residency &&
        (localMeta.residency === "starting" ||
          localMeta.residency === "live" ||
          localMeta.residency === "retained")
      ) {
        live = { ...live, state: "open" };
      }
    } else {
      const page =
        facts.plugin !== undefined
          ? facts.plugin
          : await this.options.plugins.page(ownerId, row.pluginId!, database);
      title = page?.name ?? row.title;
      live =
        page?.state === "open"
          ? { state: "open", usedBy: [] }
          : {
              state: "unavailable",
              usedBy: [],
              unavailableCode: !page
                ? "plugin-no-page"
                : page.state === "off"
                  ? "plugin-off"
                  : page.state === "offline"
                    ? "computer-offline"
                    : page.state === "stopped"
                      ? "plugin-stopped"
                      : "plugin-failed",
              unavailableReason: !page
                ? "This plugin has no page now."
                : page.state === "off"
                  ? "Set this plugin to Allow to open its page."
                  : page.state === "offline"
                    ? "This computer is offline."
                    : page.state === "stopped"
                      ? "This plugin's server is stopped."
                      : "This plugin's server failed to start.",
            };
    }
    // Each task or agent once, with the latest time its work took the tab up.
    const since = new Map<WorkOwnerKey, { owner: WorkOwner; at: string | undefined }>();
    for (const holder of live.usedBy) {
      const work = tabWorkOwner(holder);
      const key = workOwnerKey(work);
      const known = since.get(key)?.at;
      since.set(key, {
        owner: work,
        at:
          known === undefined || (holder.since !== undefined && holder.since > known)
            ? holder.since
            : known,
      });
    }
    const usedBy = [...since.keys()]
      .sort()
      .slice(0, 128)
      .map((key) => {
        const { owner: work, at } = since.get(key)!;
        return tabHolder(work, at);
      });
    const localMeta = row.kind === "page" ? this.#localTabMeta.get(row.id) : undefined;
    return TabSchema.parse({
      tabId: row.id,
      kind: row.kind,
      title,
      computer: { computerId: row.computerId, name: computer.name },
      groupId: facts.groupId === undefined ? tabGroupOf(layout, row.id) : facts.groupId,
      ...live,
      usedBy,
      openedBy: row.openedBy,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      iconRef: row.iconRef,
      preview:
        row.previewRef !== null && row.previewWidth !== null && row.previewHeight !== null
          ? { ref: row.previewRef, width: row.previewWidth, height: row.previewHeight }
          : null,
      generation: row.generation,
      ...(row.kind === "page"
        ? {
            url: row.url!,
            profile: row.profileId
              ? { profileId: row.profileId, name: facts.profile ?? row.profileName! }
              : null,
            ...(localMeta
              ? {
                  ...(localMeta.pendingUrl !== undefined
                    ? { pendingUrl: localMeta.pendingUrl }
                    : {}),
                  ...(localMeta.progress !== undefined ? { progress: localMeta.progress } : {}),
                  ...(localMeta.navigationError !== undefined
                    ? { navigationError: localMeta.navigationError }
                    : {}),
                  ...(localMeta.residency !== undefined ? { residency: localMeta.residency } : {}),
                  security: deriveBrowserSecurityState(
                    row.url ?? "about:blank",
                    localMeta.navigationError,
                  ),
                }
              : {}),
          }
        : {}),
      ...(row.kind === "window"
        ? { appName: row.windowApp!.displayName, bundleId: row.windowApp!.bundleId }
        : {}),
      ...(row.kind === "plugin" ? { pluginId: row.pluginId! } : {}),
    });
  }
  async list(
    actor: TabActor,
    input: TabListInput,
    mayNameComputer?: (deviceId: DeviceId) => boolean,
    select?: (tab: Tab) => boolean,
  ): Promise<TabListResult> {
    input = TabListInputSchema.parse(input);
    const { tabs: visible, layout } = await this.project(actor);
    const tabs = select ? visible.filter(select) : visible;
    const groups = layout.items.flatMap((item) => (item.kind === "group" ? [item.group] : []));
    const query = input.query?.toLowerCase();
    const filtered = tabs.filter(
      (tab) =>
        (!input.kind || tab.kind === input.kind) &&
        (!query ||
          [
            tab.title,
            tab.url,
            tab.profile?.name,
            tab.appName,
            tab.bundleId,
            mayNameComputer?.(tab.computer.computerId) === false ? undefined : tab.computer.name,
            groups.find((group) => group.groupId === tab.groupId)?.name,
          ].some((value) => value?.toLowerCase().includes(query))),
    );
    const filters = createHash("sha256")
      .update(canonicalJson([owner(actor), input.query ?? null, input.kind ?? null]))
      .digest("hex");
    let start = 0;
    if (input.cursor) {
      let value: unknown;
      try {
        value = JSON.parse(Buffer.from(input.cursor, "base64url").toString());
      } catch {
        throw new OpensteerError({ code: "bad_request", message: "Invalid tab cursor." });
      }
      const decoded = cursorSchema.safeParse(value);
      if (!decoded.success || decoded.data.filters !== filters)
        throw new OpensteerError({
          code: "bad_request",
          message: "Keep the same tab filters when paging.",
        });
      const index = filtered.findIndex((tab) => tab.tabId === decoded.data.after);
      if (index < 0)
        throw new OpensteerError({
          code: "conflict",
          message: "The tab list changed. List from the first page.",
        });
      start = index + 1;
    }
    const page = filtered.slice(start, start + 50);
    return {
      tabs: page,
      groups,
      pinnedTabIds: pinnedTabIds(layout).filter((id) => page.some((tab) => tab.tabId === id)),
      nextCursor:
        start + page.length < filtered.length
          ? Buffer.from(
              JSON.stringify({ version: 1, filters, after: page.at(-1)!.tabId }),
            ).toString("base64url")
          : null,
    };
  }
  /** An authorization that also runs an approved proposal's last admission, in the same transaction. */
  #readmitting(authorize: TabAuthorization, readmit: TabReadmit | undefined): TabAuthorization {
    if (!readmit) return authorize;
    return async (tx, rows, layout, replayed) => {
      await authorize(tx, rows, layout, replayed);
      await readmit(tx);
    };
  }
  #authorize(
    actor: TabActor,
    ids: readonly TabId[],
    groupIds: readonly TabGroupId[] = [],
  ): TabAuthorization {
    return async (tx, rows, layout) => {
      await this.options.authorizeMembership(actor, tx);
      const affected = new Set(ids);
      for (const item of layout.items)
        if (
          item.kind === "group" &&
          (groupIds.includes(item.group.groupId) ||
            item.group.tabIds.some((id) => affected.has(id)))
        )
          for (const id of item.group.tabIds) affected.add(id);
      const affectedRows: TabRecord[] = [];
      for (const id of affected) {
        const row = rows.find((row) => row.id === id);
        if (!row || row.ownerId !== owner(actor)) notFound();
        affectedRows.push(row);
      }
      if ((await this.options.deniedRows?.(actor, affectedRows, tx))?.size) notFound();
    };
  }
  async #writeAuthority(actor: TabActor, database: TabDatabase) {
    // Only the person has the same owner authority for both targets. Runs and
    // connections re-admit their grant for the concrete write as before.
    if (actor.kind === "person" && this.options.writeAuthority)
      return this.options.writeAuthority(actor, database);
    return {
      canRead: (row: TabRecord) => this.options.canRead(actor, row, database),
      authorize: (target: TabTarget | TabWrite) => this.options.authorize(actor, target, database),
    };
  }
  async open(
    actor: TabActor,
    targetInput: TabTarget,
    key: string,
    membershipRevision?: number,
    /** The person typed a page's address. */
    typed = false,
  ): Promise<{ tab: Tab }> {
    const { tab } = await this.#open(actor, targetInput, key, membershipRevision, typed);
    return { tab };
  }
  async #open(
    actor: TabActor,
    targetInput: TabTarget,
    key: string,
    membershipRevision?: number,
    typed = false,
  ): Promise<{ tab: Tab; layout: TabLayout; viewer?: TabViewer }> {
    if (actor.kind === "browser-binding") actor.signal?.throwIfAborted();
    const target = DeviceTabTargetSchema.parse(targetInput);
    const ownerId = owner(actor),
      database = this.options.store.database;
    await this.options.authorize(actor, target, database);
    const initialRevision = membershipRevision ?? (await this.#layoutRevision(ownerId));
    const openedBy = tabOpenedBy(
      actor.kind === "run"
        ? { kind: "task", threadId: actor.claims.threadId }
        : actor.kind === "browser-binding"
          ? actor.owner
          : null,
    );
    const hash = operationKey(actor, key);
    const id = TabIdSchema.parse(
      `tab_${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`,
    );
    let write: TabWrite;
    let rollbackOpen: (() => void) | undefined;
    let pageFence: PluginPageActivation | undefined;
    if (target.kind === "page")
      write = await this.options.pages.open(actor, target, hash, typed, (rollback) => {
        rollbackOpen = rollback;
      });
    else if (target.kind === "plugin") {
      const page = await pluginPage(this.options.store.database, ownerId, target.pluginId);
      pageFence = page.activation;
      write = {
        id,
        ownerId,
        kind: "plugin",
        computerId: page.computerId,
        pluginId: target.pluginId,
        title: page.name,
        openedBy,
      };
    } else if (target.kind === "phone") {
      const computer = await this.options.computer(ownerId, target.computerId, database);
      write = {
        id,
        ownerId,
        kind: "phone",
        computerId: target.computerId,
        title: computer.name,
        openedBy,
      };
    } else {
      const existing =
        "windowId" in target ? await this.options.store.singleton(ownerId, target) : null;
      if (existing) write = { ...existing, openedBy: existing.openedBy };
      else {
        const window = await this.options.nativeTargets.resolveWindow(
          ownerId,
          await this.options.devices.requireDeviceSelfRunnerId(target.computerId),
          "windowId" in target ? { windowId: target.windowId } : { bundleId: target.bundleId },
        );
        write = {
          id,
          ownerId,
          kind: "window",
          computerId: target.computerId,
          windowId: window.windowId,
          windowApp: window.app,
          title: window.title,
          openedBy,
        };
      }
    }
    let result: Awaited<ReturnType<TabStore["open"]>>;
    try {
      result = await this.options.store.open(
        write,
        hash,
        target,
        async (tx) => {
          const authority = await this.#writeAuthority(actor, tx);
          await authority.authorize(target);
          await authority.authorize(write);
          if (target.kind === "plugin") {
            // The same page check, again where the tab is written: a new version or Off since.
            const current = await pluginPage(tx, ownerId, target.pluginId);
            if (current.computerId !== write.computerId) notFound();
            if (
              current.activation.version !== pageFence!.version ||
              String(current.activation.generation) !== String(pageFence!.generation)
            )
              conflict();
          }
        },
        initialRevision,
        actor.agentActivity,
      );
    } catch (error) {
      rollbackOpen?.();
      if (actor.kind === "browser-binding" && write.kind === "page")
        throw new OperationOutcomeUnknown(
          "The browser opened the page but Opensteer could not register the tab.",
        );
      throw error;
    }
    const meta = tabMutationMeta(result);
    try {
      if (write.kind === "page") {
        const inserted = meta.insertedPage;
        if (inserted?.pageBinding)
          await this.options.pages.admitted?.(inserted, inserted.pageBinding.sessionId);
        else await this.options.pages.admitted?.(write);
      }
      const openedId = result.tabIds[0];
      if (!openedId) notFound();
      const baseVersion = this.#catalogs.get(ownerId)?.version ?? 0;
      // Admission can reconcile a newer descriptor or a physical close.
      const row = await this.options.store.get(ownerId, openedId);
      if (!row) notFound();
      if (!meta.replayed && actor.kind === "person") {
        this.#registerWindowBeforeProjection(ownerId, row);
      }
      const groupId = await this.#groupIdForTab(actor, openedId, result.layout, database);
      const projected = await this.#projectRows(
        actor,
        [row],
        result.layout,
        database,
        new Map([[row.id, { groupId }]]),
      );
      const tab = projected.tabs[0];
      if (!tab) notFound();
      if (!meta.replayed) {
        if (actor.kind === "person") {
          this.#applyCatalogMutation(
            ownerId,
            result.layout,
            projected.tabs,
            projected.windowIds,
            baseVersion,
          );
        } else {
          this.changed(ownerId);
        }
      }
      const viewer: TabViewer | undefined =
        actor.kind === "person" &&
        row.kind === "page" &&
        !row.closedAt &&
        row.pageBinding &&
        row.pageBinding.surfaceId === row.id &&
        tab.state === "open"
          ? {
              kind: "page",
              sessionId: row.pageBinding.sessionId,
              surfaceId: row.pageBinding.surfaceId,
            }
          : undefined;
      return { tab, layout: result.layout, ...(viewer ? { viewer } : {}) };
    } catch (error) {
      if (!meta.replayed) this.changed(ownerId);
      if (actor.kind === "browser-binding")
        throw new OperationOutcomeUnknown("The tab opened but its details could not be read.");
      throw error;
    }
  }
  async get(ownerId: UserId, tabId: TabId): Promise<Tab> {
    const actor = { kind: "person", ownerId } as const;
    const database = this.options.store.database;
    const admitted = await this.options.readAuthority?.(actor, database);
    if (!admitted) await this.options.authorizeMembership(actor, database);
    const catalog = this.#catalogs.get(ownerId);
    if (
      catalog &&
      !catalog.pending &&
      catalog.projectedVersion > 0 &&
      catalog.dirty !== null &&
      !catalog.dirty.has(tabId)
    ) {
      const cached = catalog.rows.get(tabId);
      if (cached) return cached;
    }
    const row = await this.options.store.get(ownerId, tabId);
    if (!row) notFound();
    const groupId = await this.#singleTabGroupId(ownerId, tabId, database);
    const { tabs } = await this.#projectRows(
      actor,
      [row],
      { revision: 0, items: [] },
      database,
      new Map([[row.id, { groupId }]]),
      admitted,
    );
    return tabs[0] ?? notFound();
  }
  async #row(actor: TabActor, tabId: TabId): Promise<TabRecord> {
    const row = await this.options.store.get(owner(actor), tabId);
    if (!row || !(await this.options.canRead(actor, row, this.options.store.database))) notFound();
    return row;
  }
  async connectionTab(
    actor: Extract<TabActor, { kind: "connection" | "browser-binding" }>,
    tabId: TabId,
  ) {
    return this.#row(actor, tabId);
  }
  async #fence(actor: TabActor, row: TabRecord, viewer: TabViewer): Promise<void> {
    const current = await this.#row(actor, row.id);
    if (
      current.generation !== row.generation ||
      (viewer.kind === "page"
        ? current.pageBinding?.sessionId !== viewer.sessionId ||
          current.pageBinding.surfaceId !== viewer.surfaceId
        : canonicalJson(current.pageBinding) !== canonicalJson(row.pageBinding))
    )
      conflict();
  }
  async close(
    actor: TabActor,
    tabIds: TabId[],
    key: string,
    expectedGeneration?: number,
  ): Promise<TabCloseResult> {
    const { closed, failed } = await this.#close(actor, tabIds, key, expectedGeneration);
    return { closed, failed };
  }
  async #confirmedCloses(
    actor: TabActor,
    ids: readonly TabId[],
    uncertain: Map<TabId, OperationOutcomeUnknown>,
    expectedGeneration?: number,
    unopened?: Map<TabId, OpensteerError>,
  ) {
    const confirmed = new Set<TabId>();
    const { database } = this.options.store;
    for (const id of ids) {
      if (!id.startsWith("hbt:") || !this.options.pages.confirmHostedClose) continue;
      try {
        const row = await this.#row(actor, id);
        if (actor.kind === "person" && !row.pageBinding) continue;
        if (expectedGeneration !== undefined && row.generation !== expectedGeneration) conflict();
        await this.options.authorizeMembership(actor, database);
        if ((await this.options.deniedRows?.(actor, [row], database))?.has(id)) continue;
        // Refuse before sending a command to the guest. The locked check in
        // #close also protects the pin if the layout changes during that call.
        if (actor.kind !== "person" && (await this.options.store.isPinned(owner(actor), id)))
          continue;
        await this.options.pages.confirmHostedClose(actor, row);
        confirmed.add(id);
      } catch (error) {
        if (expectedGeneration !== undefined) throw error;
        // Finish the other closes and commit only confirmed pages before reporting uncertainty.
        if (error instanceof OperationOutcomeUnknown) uncertain.set(id, error);
        if (isBrowserNotOpened(error)) unopened?.set(id, error);
      }
    }
    return confirmed;
  }
  async #close(
    actor: TabActor,
    tabIds: TabId[],
    key: string,
    expectedGeneration?: number,
  ): Promise<TabCloseResult & { layout: TabLayout }> {
    TabCloseInputSchema.parse({ tabIds });
    const ownerId = owner(actor);
    const failed: TabCloseResult["failed"] = [],
      permitted = new Set<TabId>(),
      cleanup: { row: TabRecord; closePage: boolean }[] = [];
    const uncertain = new Map<TabId, OperationOutcomeUnknown>();
    const unopened = new Map<TabId, OpensteerError>();
    const confirmed = await this.#confirmedCloses(
      actor,
      tabIds,
      uncertain,
      expectedGeneration,
      unopened,
    );
    const result = await this.options.store.close(
      ownerId,
      tabIds,
      operationKey(actor, key),
      async (tx, rows, layout, replayedTabIds) => {
        const denied = (await this.options.deniedRows?.(actor, rows, tx)) ?? new Set<TabId>();
        const kept = keptPins(actor, layout);
        for (const tabId of tabIds) {
          if (uncertain.has(tabId)) continue;
          try {
            const row = rows.find((row) => row.id === tabId);
            if (!row && replayedTabIds?.includes(tabId)) {
              // Idempotent replay of a Guest page tab that was hard-deleted on first close.
              await this.options.authorizeMembership(actor, tx);
              permitted.add(tabId);
              continue;
            }
            if (!row || row.ownerId !== ownerId || denied.has(row.id)) notFound();
            if (
              !row.closedAt &&
              tabId.startsWith("hbt:") &&
              !confirmed.has(tabId) &&
              (actor.kind !== "person" || row.pageBinding)
            ) {
              if (kept.has(tabId)) throw pinnedTabRefusal("close");
              throw unopened.get(tabId) ?? changed();
            }
            if (expectedGeneration !== undefined && row.generation !== expectedGeneration)
              conflict();
            await this.options.authorizeMembership(actor, tx);
            if (kept.has(tabId)) throw pinnedTabRefusal("close");
            permitted.add(tabId);
            // A closed tab ends its page, whoever opened it and whatever holds it: the person
            // is told it closed, so nothing of it may go on running in the browser.
            if (!row.closedAt) cleanup.push({ row, closePage: true });
          } catch (error) {
            if (expectedGeneration !== undefined) throw error;
            failed.push({
              tabId,
              error: normalizeToolError({
                code: error instanceof OpensteerError ? error.code : "internal_error",
                message:
                  error instanceof OpensteerError
                    ? error.reason === "target-unavailable"
                      ? hiddenTargetMessage
                      : error.message
                    : "Unable to close tab.",
                next: error instanceof OpensteerError ? (error.next ?? null) : null,
              }),
            });
          }
        }
      },
      (row) => permitted.has(row.id),
      actor.agentActivity,
    );
    const meta = tabMutationMeta(result);
    if (!meta.replayed) {
      const ending = cleanup
        .filter(({ row }) => result.tabIds.includes(row.id))
        .map(async ({ row, closePage }) => {
          this.#localTabMeta.delete(row.id);
          if (isGuestPageTab(row)) this.recordClosedGuestTab(row.id);
          this.options.closed?.(ownerId, row.id);
          if (row.kind === "page" && actor.kind === "person")
            this.options.pages.personClosed?.(row);
          if (row.kind === "page") await this.options.pages.closeViewers(ownerId, row, closePage);
          else if (row.kind === "phone" || row.kind === "window")
            await this.options.nativeTargets.closeOwnerViews(ownerId, row.id, row.generation);
        });
      this.#applyCatalogMutation(ownerId, result.layout);
      for (const outcome of await Promise.allSettled(ending))
        if (outcome.status === "rejected") this.options.onError(outcome.reason);
    }
    if (uncertain.size) throw uncertain.values().next().value;
    return {
      closed: result.tabIds.filter((id) => permitted.has(id)),
      failed,
      layout: result.layout,
    };
  }

  /**
   * Closes a group in one decision on the Home: the members it has now close as a close of each
   * would, and the group goes once none is left. A member that may not close stays, and so does
   * the group; the result names it.
   */
  async closeGroup(
    actor: TabActor,
    groupId: TabGroupId,
    key: string,
    readmit?: TabReadmit,
    /** The members the person was shown: only these close (`tab.group.close` `tabIds`). */
    only?: readonly TabId[],
  ): Promise<TabCloseResult & { groupClosed: boolean; layout: TabLayout }> {
    const permitted = new Map<TabId, number>(),
      cleanup: { row: TabRecord; closePage: boolean }[] = [];
    const uncertain = new Map<TabId, OperationOutcomeUnknown>();
    const confirmHosted =
      actor.kind !== "person" && this.options.pages.hasHostedPages?.()
        ? (ids: readonly TabId[]) => this.#confirmedCloses(actor, ids, uncertain)
        : undefined;
    const result = await this.options.store.closeGroup(
      owner(actor),
      groupId,
      operationKey(actor, key),
      this.#readmitting(async (tx, rows, layout) => {
        const item = layout.items.find(
          (item) => item.kind === "group" && item.group.groupId === groupId,
        );
        if (item?.kind !== "group") return;
        await this.options.authorizeMembership(actor, tx);
        const denied = (await this.options.deniedRows?.(actor, rows, tx)) ?? new Set<TabId>();
        for (const tabId of item.group.tabIds) {
          const row = rows.find((row) => row.id === tabId);
          if (!row || row.ownerId !== owner(actor) || denied.has(row.id)) continue;
          if (
            tabId.startsWith("hbt:") &&
            !confirmHosted &&
            (actor.kind !== "person" || row.pageBinding)
          )
            continue;
          permitted.set(tabId, row.generation);
          // As a close of each: the member's page ends with it.
          cleanup.push({ row, closePage: true });
        }
      }, readmit),
      (row) => permitted.get(row.id) === row.generation,
      only,
      confirmHosted,
    );
    // As a close of each member finishes: viewers end and the catalog moves, once.
    const meta = tabMutationMeta(result);
    if (!meta.replayed) {
      const ending = cleanup
        .filter(({ row }) => result.tabIds.includes(row.id))
        .map(async ({ row, closePage }) => {
          this.#localTabMeta.delete(row.id);
          if (isGuestPageTab(row)) this.recordClosedGuestTab(row.id);
          this.options.closed?.(owner(actor), row.id);
          if (row.kind === "page" && actor.kind === "person")
            this.options.pages.personClosed?.(row);
          if (row.kind === "page")
            await this.options.pages.closeViewers(owner(actor), row, closePage);
          else if (row.kind === "phone" || row.kind === "window")
            await this.options.nativeTargets.closeOwnerViews(owner(actor), row.id, row.generation);
        });
      this.#applyCatalogMutation(owner(actor), result.layout);
      for (const outcome of await Promise.allSettled(ending))
        if (outcome.status === "rejected") this.options.onError(outcome.reason);
    }
    if (uncertain.size) throw uncertain.values().next().value;
    // A later arrival keeps the group, but was never asked to close.
    const failed: TabCloseResult["failed"] = result.keptTabIds
      .filter((id) => !only || only.includes(id))
      .map((tabId) => ({
        tabId,
        error: normalizeToolError({
          code: "not_found",
          message: "This tab is no longer in the list.",
          next: null,
        }),
      }));
    return {
      // The store's answer, a replay's included: exactly the members this close took.
      closed: result.tabIds,
      failed,
      groupClosed: result.keptTabIds.length === 0,
      layout: result.layout,
    };
  }

  async reopen(
    actor: TabActor,
    tabId: TabId | undefined,
    key: string,
  ): Promise<{ tab: Tab; layout: TabLayout; reopenAt?: ClosedPosition }> {
    const ownerId = owner(actor);
    const database = this.options.store.database;
    const result = await this.options.store.reopen(
      ownerId,
      tabId,
      operationKey(actor, key),
      async (tx, rows, _layout, replayedTabIds) => {
        const targetId = tabId ?? replayedTabIds?.[0];
        const row = targetId
          ? (rows.find((row) => row.id === targetId) ??
            (await this.options.store.get(ownerId, targetId, true, tx)))
          : rows
              .filter((row) => row.closedAt && !isGuestPageTab(row))
              .sort(
                (a, b) => b.closedAt!.getTime() - a.closedAt!.getTime() || a.id.localeCompare(b.id),
              )[0];
        if (!row || isGuestPageTab(row) || !(await this.options.canRead(actor, row, tx)))
          notFound();
        await this.options.authorize(actor, row, tx);
      },
    );
    const meta = tabMutationMeta(result);
    try {
      const reopenedId = result.tabIds[0];
      if (!reopenedId) notFound();
      const baseVersion = this.#catalogs.get(ownerId)?.version ?? 0;
      const visibleLayout = await this.#projectVisibleLayout(actor, result.layout, database);
      const row = await this.options.store.get(ownerId, reopenedId, reopenedId.startsWith("hbt:"));
      if (!row) notFound();
      if (!row.closedAt && !meta.replayed && actor.kind === "person") {
        this.#registerWindowBeforeProjection(ownerId, row);
      }
      const groupId = tabGroupOf(visibleLayout, reopenedId);
      const projected = await this.#projectRows(
        actor,
        [row],
        visibleLayout,
        database,
        new Map([[row.id, { groupId }]]),
      );
      const tab = projected.tabs[0];
      if (!tab) notFound();
      if (row.closedAt) {
        // The hosted frame will supply a new ID. Only disclose anchors the person can see.
        const at = actor.kind === "person" && row.closedPosition;
        if (
          at &&
          (!at.beforeTabId || layoutGroupMap(visibleLayout).get(at.beforeTabId) === at.groupId) &&
          (!at.groupId ||
            visibleLayout.items.some(
              (item) => item.kind === "group" && item.group.groupId === at.groupId,
            ))
        )
          return { tab, layout: visibleLayout, reopenAt: at };
        return { tab, layout: visibleLayout };
      }
      if (!meta.replayed) {
        if (actor.kind === "person") {
          this.#applyCatalogMutation(
            ownerId,
            result.layout,
            projected.tabs,
            projected.windowIds,
            baseVersion,
          );
        } else {
          this.changed(ownerId);
        }
      }
      const viewer: TabViewer | undefined =
        actor.kind === "person" &&
        row.kind === "page" &&
        !row.closedAt &&
        row.pageBinding &&
        row.pageBinding.surfaceId === row.id &&
        tab.state === "open"
          ? {
              kind: "page",
              sessionId: row.pageBinding.sessionId,
              surfaceId: row.pageBinding.surfaceId,
            }
          : undefined;
      return { tab, layout: visibleLayout, ...(viewer ? { viewer } : {}) };
    } catch (error) {
      if (!meta.replayed) this.changed(ownerId);
      throw error;
    }
  }
  async activate(
    ownerId: UserId,
    tabId: TabId,
    key: string,
  ): Promise<{ tab: Tab; viewer: TabViewer }> {
    const actor = { kind: "person", ownerId } as const;
    const row = await this.options.store.get(ownerId, tabId);
    if (!row) notFound();
    const authority = await this.#writeAuthority(actor, this.options.store.database);
    if (!(await authority.canRead(row))) notFound();
    await authority.authorize(row);
    let viewer: TabViewer;
    if (row.kind === "page") viewer = await this.options.pages.activate(ownerId, row, key);
    else if (row.kind === "plugin") {
      if (!(await this.options.plugins.page(ownerId, row.pluginId!))) notFound();
      viewer = { kind: "plugin", pluginId: row.pluginId! };
    } else {
      const view =
        row.kind === "phone" && this.options.deviceNativeTargets
          ? await this.options.deviceNativeTargets.openOwnerView(
              ownerId,
              {
                tabId,
                tabGeneration: row.generation,
                computerId: row.computerId,
                target: { kind: "phone", display: "main" },
              },
              key,
            )
          : await this.options.nativeTargets.openOwnerView(
              ownerId,
              {
                tabId,
                tabGeneration: row.generation,
                computerId: await this.options.devices.requireDeviceSelfRunnerId(row.computerId),
                target:
                  row.kind === "phone"
                    ? { kind: "phone", display: "main" }
                    : { kind: "app", app: row.windowApp!, windowId: row.windowId! },
              },
              key,
            );
      viewer = { kind: row.kind === "phone" ? "phone" : "window", view };
    }
    this.changed(ownerId, [tabId]);
    const catalogBeforeGet = this.#catalogs.get(ownerId);
    const versionBeforeGet = catalogBeforeGet?.version;
    const epochBeforeGet = catalogBeforeGet?.structureEpoch;
    let tab: Tab;
    try {
      tab = await this.get(ownerId, tabId);
      await this.#fence(actor, row, viewer);
    } catch (error) {
      if (row.kind === "window" || row.kind === "phone")
        await this.options.nativeTargets.closeOwnerViews(ownerId, tabId, row.generation);
      throw error;
    }
    const catalog = this.#catalogs.get(ownerId);
    if (
      catalog &&
      catalog === catalogBeforeGet &&
      catalog.version === versionBeforeGet &&
      catalog.structureEpoch === epochBeforeGet &&
      !catalog.pending &&
      catalog.projectedVersion > 0 &&
      catalog.dirty !== null &&
      catalog.rows.has(tabId)
    ) {
      catalog.rows.set(tabId, tab);
      catalog.rowVersions.set(tabId, versionBeforeGet);
      catalog.dirty.delete(tabId);
    }
    return { tab, viewer };
  }
  async organize(
    actor: TabActor,
    input: TabOrganizeInput,
    key: string,
  ): Promise<TabOrganizeResult> {
    const { tabs, groups } = await this.#organize(actor, input, key);
    return { tabs, groups };
  }
  async #organize(
    actor: TabActor,
    input: TabOrganizeInput,
    key: string,
  ): Promise<TabOrganizeResult & { layout: TabLayout }> {
    PersonTabOrganizeInputSchema.parse(input);
    const ownerId = owner(actor);
    const database = this.options.store.database;
    if (input.pinned !== undefined && actor.kind !== "person")
      throw refused("forbidden", "Only the person pins and unpins tabs.", "Leave pins to them.");
    const admitted = this.#authorize(
      actor,
      [...input.tabIds, ...(input.beforeTabId ? [input.beforeTabId] : [])],
      input.group && "groupId" in input.group ? [input.group.groupId] : [],
    );
    const result = await this.options.store.organize(
      ownerId,
      input,
      operationKey(actor, key),
      async (tx, rows, layout, replayed) => {
        await admitted(tx, rows, layout, replayed);
        const kept = keptPins(actor, layout);
        if (!replayed && input.tabIds.some((id) => kept.has(id))) throw pinnedTabRefusal("move");
      },
    );
    const meta = tabMutationMeta(result);
    try {
      const baseVersion = this.#catalogs.get(ownerId)?.version ?? 0;
      const visibleLayout = await this.#projectVisibleLayout(actor, result.layout, database);
      const groupByTab = layoutGroupMap(visibleLayout);
      const fetched = await this.options.store.rows(ownerId, input.tabIds);
      const byId = new Map(fetched.map((row) => [row.id, row]));
      const orderedRows = input.tabIds.flatMap((id) => {
        const row = byId.get(id);
        return row ? [row] : [];
      });
      const groupCatalog = new Map(
        orderedRows.map((row) => [row.id, { groupId: groupByTab.get(row.id) ?? null }]),
      );
      const projected = await this.#projectRows(
        actor,
        orderedRows,
        visibleLayout,
        database,
        groupCatalog,
      );
      if (!meta.replayed) {
        if (actor.kind === "person") {
          this.#applyCatalogMutation(
            ownerId,
            result.layout,
            projected.tabs,
            projected.windowIds,
            baseVersion,
          );
        } else {
          this.#applyCatalogMutation(ownerId, result.layout);
        }
      }
      return {
        tabs: projected.tabs,
        groups: visibleLayout.items.flatMap((item) => (item.kind === "group" ? [item.group] : [])),
        layout: visibleLayout,
      };
    } catch (error) {
      if (!meta.replayed) this.changed(ownerId);
      throw error;
    }
  }
  async updateGroup(actor: TabActor, input: TabGroupUpdateInput, key: string) {
    const { group } = await this.#updateGroup(actor, input, key);
    return { group };
  }
  async #updateGroup(
    actor: TabActor,
    input: TabGroupUpdateInput,
    key: string,
    readmit?: TabReadmit,
  ): Promise<{ group: TabGroup; layout: TabLayout }> {
    TabGroupUpdateInputSchema.parse(input);
    const ownerId = owner(actor);
    const database = this.options.store.database;
    const result = await this.options.store.updateGroup(
      ownerId,
      input,
      operationKey(actor, key),
      this.#readmitting(this.#authorize(actor, [], [input.groupId]), readmit),
    );
    const meta = tabMutationMeta(result);
    if (!meta.replayed) {
      this.#applyCatalogMutation(ownerId, result.layout);
    }
    const visibleLayout = await this.#projectVisibleLayout(actor, result.layout, database);
    const item = visibleLayout.items.find(
      (item) => item.kind === "group" && item.group.groupId === input.groupId,
    );
    if (item?.kind !== "group") notFound();
    return { group: item.group, layout: visibleLayout };
  }
  async deleteGroup(actor: TabActor, groupId: TabGroupId, key: string, readmit?: TabReadmit) {
    const ownerId = owner(actor);
    const result = await this.options.store.deleteGroup(
      ownerId,
      groupId,
      operationKey(actor, key),
      this.#readmitting(this.#authorize(actor, [], [groupId]), readmit),
    );
    const meta = tabMutationMeta(result);
    if (!meta.replayed) {
      this.#applyCatalogMutation(ownerId, result.layout);
    }
    return {
      layout: result.layout,
    };
  }
  async registerLocal(
    ownerId: UserId,
    input: TabRegisterLocalInput,
    key: string,
  ): Promise<TabLocalSyncResult> {
    const parsed = TabRegisterLocalInputSchema.parse(input);
    const { runnerId, ...tab } = parsed;
    return this.#syncLocal({ kind: "person", ownerId }, { runnerId, tabs: [tab] }, key, {
      type: "tab.registerLocal",
      asked: parsed,
    });
  }

  async syncLocal(
    ownerId: UserId,
    input: TabSyncLocalInput,
    key: string,
  ): Promise<TabLocalSyncResult> {
    const parsed = TabSyncLocalInputSchema.parse(input);
    return this.#syncLocal({ kind: "person", ownerId }, parsed, key, {
      type: "tab.syncLocal",
      asked: parsed,
    });
  }

  async #validateLocalSyncTarget(
    actor: Extract<TabActor, { kind: "person" }>,
    runnerId: RunnerId,
    profileIds: readonly BrowserProfileId[],
    database: TabDatabase,
    sync: boolean,
  ): Promise<{ computerId: DeviceId; profileNames: Map<BrowserProfileId, string> }> {
    const ownerId = actor.ownerId;
    await this.options.authorizeMembership(actor, database);
    const hasSelectFrom = typeof (database as { selectFrom?: unknown }).selectFrom === "function";
    const [computerId, runner, profileRows] = await Promise.all([
      hasSelectFrom
        ? requireSelfDeviceId(database, runnerId)
        : this.options.devices.requireSelfDeviceId(runnerId),
      hasSelectFrom
        ? database
            .selectFrom("runners")
            .select(["id", "ownerKind", "ownerUserId", "revokedAt"])
            .where("id", "=", runnerId)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      hasSelectFrom && profileIds.length
        ? Promise.all([
            database
              .selectFrom("browserProfiles")
              .select(["id", "name", "homeRunnerId", "storageRunnerId", "archivedAt"])
              .where("purpose", "=", "person")
              .where("ownerId", "=", ownerId)
              .where("id", "in", profileIds)
              .execute(),
            database
              .selectFrom("browserProfileDeletions")
              .select(["profileId"])
              .where("profileId", "in", profileIds)
              .execute(),
          ])
        : Promise.resolve(undefined),
    ]);
    const computer = await this.options.computer(ownerId, computerId, database);
    if (computer.removed) {
      throw new OpensteerError({
        code: "forbidden",
        message: "This device has been removed.",
      });
    }
    const profileNames = new Map<BrowserProfileId, string>();
    if (hasSelectFrom) {
      if (
        !runner ||
        runner.revokedAt !== null ||
        (runner.ownerKind === "user" && runner.ownerUserId !== ownerId)
      ) {
        throw new OpensteerError({
          code: "forbidden",
          message: "This device is not enrolled or has been revoked.",
        });
      }
      if (profileRows) {
        const [profiles, deletions] = profileRows;
        const deletedIds = new Set(deletions.map((entry) => entry.profileId));
        const byId = new Map(profiles.map((entry) => [entry.id, entry]));
        for (const profileId of profileIds) {
          const profile = byId.get(profileId);
          if (!profile || profile.archivedAt !== null || deletedIds.has(profileId)) {
            if (sync) continue;
            throw new OpensteerError({
              code: "not_found",
              message: "This browser profile is unavailable.",
            });
          }
          const owningRunnerId = profile.homeRunnerId ?? profile.storageRunnerId;
          if (
            owningRunnerId !== runnerId ||
            (profile.storageRunnerId !== null && profile.storageRunnerId !== runnerId)
          ) {
            if (sync) continue;
            throw new OpensteerError({
              code: "forbidden",
              message: "This browser profile does not belong to this device.",
            });
          }
          profileNames.set(profileId, profile.name);
        }
      }
    }
    return { computerId, profileNames };
  }

  async #localSyncRows(ownerId: UserId, ids: readonly TabId[]) {
    const { rows, layout } = await this.#catalog(ownerId);
    return { tabs: [...new Set(ids)].flatMap((id) => rows.get(id) ?? []), layout };
  }

  async #syncLocal(
    actor: Extract<TabActor, { kind: "person" }>,
    input: TabSyncLocalInput,
    key: string,
    /** The device's own command, as it sent it. */
    command:
      | { readonly type: "tab.registerLocal"; readonly asked: TabRegisterLocalInput }
      | { readonly type: "tab.syncLocal"; readonly asked: TabSyncLocalInput },
  ): Promise<TabLocalSyncResult> {
    const ownerId = actor.ownerId;
    const database = this.options.store.database;
    const profileIds = [
      ...new Set(input.tabs.flatMap((tab) => (tab.profileId ? [tab.profileId] : []))),
    ];
    const { computerId, profileNames } = await this.#validateLocalSyncTarget(
      actor,
      input.runnerId,
      profileIds,
      database,
      command.type === "tab.syncLocal",
    );
    const tombstonedTabIds = new Set<TabId>();
    for (const { tabId } of input.tabs) {
      if (this.isGuestTabTombstoned(tabId)) tombstonedTabIds.add(tabId);
    }

    // Pure transient `tab.syncLocal` updates (e.g. progress, pendingUrl, navigationError,
    // residency when persisted tab state didn't change) skip Postgres writes altogether.
    if (
      command.type === "tab.syncLocal" &&
      !input.closedTabIds?.length &&
      !input.closedTabs?.length &&
      profileNames.size === profileIds.length &&
      !tombstonedTabIds.size
    ) {
      const catalog = this.#catalogs.get(ownerId);
      if (
        catalog &&
        !catalog.pending &&
        catalog.projectedVersion > 0 &&
        catalog.dirty !== null &&
        catalog.complete
      ) {
        let allPersistedMatch = true;
        for (const entry of input.tabs) {
          const existing = catalog.rows.get(entry.tabId);
          if (
            !existing ||
            catalog.dirty.has(entry.tabId) ||
            (entry.generation !== undefined && existing.generation !== entry.generation) ||
            existing.kind !== "page" ||
            existing.computer.computerId !== computerId ||
            (existing.profile?.profileId ?? null) !== entry.profileId
          ) {
            allPersistedMatch = false;
            break;
          }
          const expectedProfileName = entry.profileId
            ? (profileNames.get(entry.profileId) ?? "Profile")
            : null;
          const expectedTitle = outsideName(entry.title, 1024);
          const expectedUrl = storablePageUrl(entry.url)
            ? entry.url
            : (existing.url ?? "about:blank");
          if (
            (existing.profile?.name ?? null) !== expectedProfileName ||
            existing.title !== expectedTitle ||
            existing.url !== expectedUrl
          ) {
            allPersistedMatch = false;
            break;
          }
        }
        if (allPersistedMatch) {
          if (input.ackedClosedTabIds?.length) {
            const incomingIds = new Set(input.tabs.map((tab) => tab.tabId));
            this.acknowledgeClosedGuestTabs(
              input.ackedClosedTabIds.filter((tabId) => !incomingIds.has(tabId)),
            );
          }
          const stateChangedIds: TabId[] = [];
          const patchedEntries: { tabId: TabId; meta: LocalTabRuntimeMeta }[] = [];
          for (const entry of input.tabs) {
            const nextMeta = buildLocalTabMeta(entry) ?? undefined;
            const prevMeta = this.#localTabMeta.get(entry.tabId);
            if (sameLocalTabMeta(prevMeta, nextMeta)) continue;
            if (!nextMeta) {
              this.#localTabMeta.delete(entry.tabId);
              stateChangedIds.push(entry.tabId);
              continue;
            }
            this.#localTabMeta.set(entry.tabId, {
              ...nextMeta,
              ownerId,
              profileId: entry.profileId,
            });
            const existing = catalog.rows.get(entry.tabId)!;
            if (
              existing.state === "unavailable" ||
              isActiveLocalResidency(prevMeta?.residency) !==
                isActiveLocalResidency(nextMeta.residency)
            ) {
              stateChangedIds.push(entry.tabId);
            } else {
              patchedEntries.push({ tabId: entry.tabId, meta: nextMeta });
            }
          }
          if (stateChangedIds.length > 0) {
            this.changed(ownerId, [
              ...stateChangedIds,
              ...patchedEntries.map(({ tabId }) => tabId),
            ]);
            return {
              ...(await this.#localSyncRows(
                ownerId,
                input.tabs.map((tab) => tab.tabId),
              )),
              closeTabIds: [],
            };
          }
          for (const { tabId, meta } of patchedEntries) {
            const existing = catalog.rows.get(tabId);
            if (!existing) continue;
            const {
              pendingUrl: _pendingUrl,
              progress: _progress,
              navigationError: _navigationError,
              residency: _residency,
              ...baseTab
            } = existing;
            catalog.rows.set(tabId, {
              ...baseTab,
              ...(meta.pendingUrl !== undefined ? { pendingUrl: meta.pendingUrl } : {}),
              ...(meta.progress !== undefined ? { progress: meta.progress } : {}),
              ...(meta.navigationError !== undefined
                ? { navigationError: meta.navigationError }
                : {}),
              ...(meta.residency !== undefined ? { residency: meta.residency } : {}),
              security: deriveBrowserSecurityState(
                existing.url ?? "about:blank",
                meta.navigationError,
              ),
            });
          }
          return {
            tabs: [...new Set(input.tabs.map((tab) => tab.tabId))].map((id) =>
              catalog.rows.get(id)!,
            ),
            layout: catalog.layout,
            closeTabIds: [],
          };
        }
      }
    }

    const closedRowsToCleanup: TabRecord[] = [];
    const closedInputSet = new Set([
      ...(input.closedTabIds ?? []),
      ...(input.closedTabs ?? []).map((tab) => tab.tabId),
    ]);
    const result = await this.options.store.syncLocal(
      {
        ownerId,
        computerId,
        tabs: input.tabs.map((tab) => ({
          tabId: tab.tabId,
          profileId: tab.profileId,
          profileName: tab.profileId ? (profileNames.get(tab.profileId) ?? "Profile") : null,
          url: tab.url,
          title: tab.title,
          ...(tab.openerTabId !== undefined ? { openerTabId: tab.openerTabId } : {}),
          ...(tab.afterTabId !== undefined ? { afterTabId: tab.afterTabId } : {}),
          ...(tab.generation !== undefined ? { generation: tab.generation } : {}),
        })),
        ...(input.closedTabIds?.length ? { closedTabIds: input.closedTabIds } : {}),
        closedTabs: input.closedTabs,
        tombstonedTabIds,
      },
      { key: operationKey(actor, key), ...command },
      async (tx, rows) => {
        closedRowsToCleanup.length = 0;
        const allowed = await this.#validateLocalSyncTarget(
          actor,
          input.runnerId,
          profileIds,
          tx,
          command.type === "tab.syncLocal",
        );
        // A close may have committed while this sync was waiting for the layout lock.
        for (const { tabId } of input.tabs)
          if (this.isGuestTabTombstoned(tabId)) tombstonedTabIds.add(tabId);
        if (closedInputSet.size) {
          for (const row of rows) {
            if (
              !row.closedAt &&
              row.kind === "page" &&
              row.computerId === computerId &&
              closedInputSet.has(row.id)
            ) {
              closedRowsToCleanup.push(row);
            }
          }
        }
        return allowed.profileNames;
      },
    );
    const meta = tabMutationMeta(result);
    if (!meta.replayed) {
      for (const tabId of result.closedGuestTabIds) this.recordClosedGuestTab(tabId);
      for (const tabId of result.closedTabIds) this.#localTabMeta.delete(tabId);
      for (const tabId of result.closeTabIds) this.#localTabMeta.delete(tabId);
      const syncedSet = new Set(result.tabIds);
      const staleSet = result.staleTabIds?.length ? new Set(result.staleTabIds) : null;
      const localMetaChangedIds: TabId[] = [];
      for (const entry of input.tabs) {
        if (!syncedSet.has(entry.tabId) || staleSet?.has(entry.tabId)) continue;
        const nextMeta = buildLocalTabMeta(entry) ?? undefined;
        const prevMeta = this.#localTabMeta.get(entry.tabId);
        if (sameLocalTabMeta(prevMeta, nextMeta)) continue;
        if (nextMeta)
          this.#localTabMeta.set(entry.tabId, { ...nextMeta, ownerId, profileId: entry.profileId });
        else this.#localTabMeta.delete(entry.tabId);
        localMetaChangedIds.push(entry.tabId);
      }
      if (input.ackedClosedTabIds?.length) {
        const incomingIds = new Set(input.tabs.map((tab) => tab.tabId));
        this.acknowledgeClosedGuestTabs(
          input.ackedClosedTabIds.filter((tabId) => !incomingIds.has(tabId)),
        );
      }
      const ending = closedRowsToCleanup
        .filter((row) => result.closedTabIds.includes(row.id))
        .map(async (row) => {
          this.options.closed?.(ownerId, row.id);
          this.options.pages.personClosed?.(row);
          await this.options.pages.closeViewers(ownerId, row, true);
        });
      if (meta.layoutChanged === false) {
        const dirtyIds = [...new Set([...(meta.changedTabIds ?? []), ...localMetaChangedIds])];
        if (dirtyIds.length > 0) this.changed(ownerId, dirtyIds);
      } else {
        this.changed(ownerId);
      }
      for (const outcome of await Promise.allSettled(ending))
        if (outcome.status === "rejected") this.options.onError(outcome.reason);
    }
    await this.options.authorizeMembership(actor, database);
    const { tabs, layout } = await this.#localSyncRows(ownerId, result.tabIds);
    // A retry can replay a successful registration after another device closed the tab.
    // Its receipt describes the original write, but the device needs today's close decision.
    if (meta.replayed) {
      const open = new Set(tabLayoutIds(layout));
      const closeTabIds = new Set(result.closeTabIds);
      for (const id of result.tabIds) if (!open.has(id)) closeTabIds.add(id);
      return { tabs, layout, closeTabIds: [...closeTabIds] };
    }
    return { tabs, layout, closeTabIds: result.closeTabIds };
  }

  /** `readmit`: an approved proposal's last admission, run where a group's change is made. */
  async executeCommand(
    /** The person by their id, or an agent the command door admitted, as its tab actor. */
    by: UserId | TabActor,
    command: TabCommand,
    readmit?: TabReadmit,
  ): Promise<TabCommandResult> {
    const actor: TabActor = typeof by === "string" ? { kind: "person", ownerId: by } : by;
    const ownerId = owner(actor);
    switch (command.type) {
      case "tab.open":
        return {
          type: command.type,
          ...(await this.#open(
            actor,
            command.target,
            command.idempotencyKey,
            undefined,
            command.typed === true,
          )),
        };
      case "tab.reopen":
        return {
          type: command.type,
          ...(await this.reopen(actor, command.tabId, command.idempotencyKey)),
        };
      case "tab.close":
        return {
          type: command.type,
          ...(await this.#close(actor, command.tabIds, command.idempotencyKey)),
        };
      case "tab.activate":
        // Bringing a tab to the person's own screen is theirs alone.
        if (actor.kind !== "person") notFound();
        return {
          type: command.type,
          ...(await this.activate(ownerId, command.tabId, command.idempotencyKey)),
        };
      case "tab.organize": {
        const { type, idempotencyKey, ...input } = command;
        const { tabs, layout } = await this.#organize(actor, input, idempotencyKey);
        return { type, tabs, layout };
      }
      case "tab.group.update": {
        const { type, idempotencyKey, ...input } = command;
        return {
          type,
          ...(await this.#updateGroup(actor, input, idempotencyKey, readmit)),
        };
      }
      case "tab.group.delete":
        return {
          type: command.type,
          ...(await this.deleteGroup(actor, command.groupId, command.idempotencyKey, readmit)),
        };
      case "tab.group.close":
        return {
          type: command.type,
          ...(await this.closeGroup(
            actor,
            command.groupId,
            command.idempotencyKey,
            readmit,
            command.tabIds,
          )),
        };
      case "tab.registerLocal": {
        if (actor.kind !== "person") notFound();
        const { type, idempotencyKey, ...input } = command;
        return {
          type,
          ...(await this.registerLocal(ownerId, input, idempotencyKey)),
        };
      }
      case "tab.syncLocal": {
        if (actor.kind !== "person") notFound();
        const { type, idempotencyKey, ...input } = command;
        return {
          type,
          ...(await this.syncLocal(ownerId, input, idempotencyKey)),
        };
      }
    }
  }
  async bootstrap(ownerId: UserId, maxBytes: number): Promise<TabBootstrap> {
    const { tabs, layout } = await this.project({ kind: "person", ownerId });
    const result: TabBootstrap = { tabs: [], layout, complete: tabs.length === 0 };
    let bytes = Buffer.byteLength(JSON.stringify(result));
    if (bytes > maxBytes)
      throw new OpensteerError({
        code: "conflict",
        message: "Tab layout exceeds the snapshot byte budget.",
      });
    for (const tab of tabs) {
      const size = Buffer.byteLength(JSON.stringify(tab)) + (result.tabs.length ? 1 : 0);
      if (bytes + size > maxBytes) break;
      result.tabs.push(tab);
      bytes += size;
    }
    result.complete = result.tabs.length === tabs.length;
    return result;
  }
  async resourceTabs(
    ownerId: UserId,
    database: TabDatabase,
    input: Parameters<TabStore["resourceTabs"]>[2],
  ) {
    const store = this.options.store;
    const rows = await store.resourceTabs(database, ownerId, input);
    const groups = await store.resourcePageGroups(
      database,
      ownerId,
      rows.map(({ id }) => id),
    );
    const catalog = new Map(rows.map(({ id }) => [id, { groupId: groups.get(id) ?? null }]));
    const { tabs } = await this.#projectRows(
      { kind: "person", ownerId },
      rows,
      { revision: 0, items: [] },
      database,
      catalog,
    );
    const byId = new Map(tabs.map((tab) => [tab.tabId, tab]));
    return rows
      .map((row) => {
        const tab = byId.get(row.id);
        return {
          id: row.id,
          tab,
          ...(tab?.kind === "page" &&
          tab.state === "open" &&
          row.pageBinding &&
          row.pageBinding.surfaceId === row.id
            ? { sessionId: row.pageBinding.sessionId }
            : {}),
        };
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, input.limit);
  }

  async resourceLayout(
    ownerId: UserId,
    database: TabDatabase,
    input: Parameters<TabStore["resourceLayout"]>[2],
  ) {
    await this.options.authorizeMembership({ kind: "person", ownerId }, database);
    return this.options.store.resourceLayout(database, ownerId, input);
  }
  async *browserScriptPages(actor: BrowserBindingTabActor): AsyncGenerator<TabRecord> {
    const db = this.options.store.database;
    const canRead = this.options.readAuthority
      ? await this.options.readAuthority(actor, db)
      : (row: TabRecord) => this.options.canRead(actor, row, db);
    let after: TabId | undefined;
    for (;;) {
      actor.signal?.throwIfAborted();
      const rows = await this.options.store.resourceTabs(db, owner(actor), {
        limit: 32,
        ...(after ? { after } : {}),
      });
      for (const row of rows) {
        actor.signal?.throwIfAborted();
        if (row.kind === "page" && (await canRead(row))) yield row;
      }
      if (rows.length < 32) return;
      after = rows.at(-1)!.id;
    }
  }

  async requireOpenPage(claims: RunToolScope, tabId: TabId): Promise<PageAgentBinding> {
    return this.#bindPage({ kind: "run", claims }, tabId);
  }
  async bindBrowserScript(
    actor: BrowserBindingTabActor,
    tabId: TabId,
    options?: { savedProfileOnly: boolean; expectedGeneration?: number },
  ): Promise<PageAgentBinding> {
    return this.#bindPage(actor, tabId, options);
  }
  async #bindPage(
    actor: Extract<TabActor, { kind: "run" | "browser-binding" }>,
    tabId: TabId,
    options?: { savedProfileOnly: boolean; expectedGeneration?: number },
  ) {
    const row = await this.#row(actor, tabId);
    if (options?.expectedGeneration !== undefined && row.generation !== options.expectedGeneration)
      conflict();
    if (row.kind !== "page")
      throw new OpensteerError({
        code: "bad_request",
        message: "Use Browser Harness only with a page tab.",
      });
    if (options?.savedProfileOnly && !row.profileId)
      throw hiddenTarget("This browser connection requires a granted saved profile.", "forbidden");
    await this.options.authorize(actor, row, this.options.store.database);
    if (actor.kind === "browser-binding") actor.signal?.throwIfAborted();
    const binding =
      actor.kind === "run"
        ? await this.options.pages.bind(actor.claims, row)
        : await this.options.pages.bindBrowserScript!(actor, row);
    try {
      const current = await this.#row(actor, tabId);
      if (current.generation !== row.generation) conflict();
      return binding;
    } catch (error) {
      if (binding.reopened)
        throw new OperationOutcomeUnknown("The tab reopened but its details could not be read.");
      throw error;
    }
  }
  async authorizeBind(claims: RunToolScope, tabId: TabId): Promise<void> {
    await this.#row({ kind: "run", claims }, tabId);
  }

  async authorizeShow(actor: TabActor, tabId: TabId): Promise<Tab> {
    const database = this.options.store.database;
    const row = await this.#row(actor, tabId);
    const { tabs } = await this.#projectRows(
      actor,
      [row],
      { revision: 0, items: [] },
      database,
      new Map([[row.id, { groupId: null }]]),
    );
    const tab = tabs[0];
    if (!tab) notFound();
    if (tab.state === "unavailable")
      throw new OpensteerError({ code: "conflict", message: tab.unavailableReason! });
    return tab;
  }
}

interface PluginPageActivation {
  readonly version: number;
  readonly generation: number;
}
type PluginTabPage = NonNullable<Awaited<ReturnType<PluginTabPort["page"]>>>;

/**
 * A plugin's page as a tab opens it, from the canonical record: the one page check (Off, and a
 * page in the active version), the plugin's name, and the computer its page is placed on.
 */
async function pluginPage(database: TabDatabase, ownerId: UserId, pluginId: string) {
  const { items } = await new PluginStore(database).inventoryPage(ownerId, {
    pluginIds: [pluginId],
    limit: 1,
  });
  const plugin = items[0];
  if (!plugin || plugin.access === "off" || plugin.pageSource === null) notFound();
  const place = plugin.pageComputerId;
  if (!place) notFound();
  const activation: PluginPageActivation = {
    version: plugin.version,
    generation: plugin.activationGeneration,
  };
  return { activation, name: plugin.name, computerId: await requireSelfDeviceId(database, place) };
}
