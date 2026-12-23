import {
  tabGroupsMaxPerOwner,
  tabsMaxPerOwner,
  type BrowserSessionId,
  type Tab,
  type TabLayout,
  type UserId,
} from "@opensteer/core";
import { authorizedSyncState, withPersonalSyncRead } from "@opensteer/database/personal-sync-store";
import { InventoryHistory } from "@opensteer/protocol/inventory-history";
import {
  personalResourceChangesMaxRows,
  PersonalResourceDetailSchema,
} from "@opensteer/protocol/resources";
import {
  fitsResourcePage,
  readResourceCursor,
  resourceConflict,
  resourcePage,
  type ResourceDetail,
  type ResourceInput,
} from "../server/resource-page.js";
import type { HostServerDependencies } from "../server.js";

type TabKind = "tab" | "tab-layout";
type TabRow = { readonly id: string; readonly tab: Tab; readonly sessionId?: BrowserSessionId };
type LayoutItem = TabLayout["items"][number];

const rowData = (rows: readonly TabRow[], complete: boolean) => {
  const sessions = rows.flatMap(({ id, sessionId }) => (sessionId ? [[id, sessionId]] : []));
  return {
    kind: "tab" as const,
    tabs: { tabs: rows.map(({ tab }) => tab), layout: { revision: 0, items: [] }, complete },
    ...(sessions.length ? { pageSessions: Object.fromEntries(sessions) } : {}),
  };
};
const holds = (item: LayoutItem, id: string) =>
  item.kind === "tab"
    ? item.tabId === id
    : item.group.groupId === id || item.group.tabIds.some((tabId) => tabId === id);

/**
 * Runs one read at a time, so each is newer than the one before. Whoever asks while one runs shares
 * the next, which begins after they asked: many readers of one change cost one read.
 */
function sharedRead<Result>(read: () => Promise<Result>): () => Promise<Result> {
  let last: Promise<unknown> = Promise.resolve();
  let next: Promise<Result> | undefined;
  return () => {
    if (next) return next;
    const flying = last.then(() => {
      next = undefined;
      return read();
    });
    last = flying.catch(() => undefined);
    return (next = flying);
  };
}

/**
 * What `resources.detail.get` answers for a person's tabs. A person can have a thousand open while
 * agents change them all day, so a reader that names the rows it holds is sent only what changed.
 */
export class TabInventory {
  readonly #dependencies: HostServerDependencies;
  readonly #owners = new Map<UserId, ReturnType<typeof this.reads>>();

  constructor(dependencies: HostServerDependencies) {
    this.#dependencies = dependencies;
  }

  /** Every reader of one change shares one read of it. */
  private reads(ownerId: UserId) {
    const { resourceRevisions, store, tabs } = this.#dependencies;
    const history = new InventoryHistory<TabRow>();
    // The revision is taken before a read opens, so its data is never older than what it reports.
    return {
      history,
      rows: sharedRead(async () => {
        const revision = resourceRevisions.get("tab");
        const found = await withPersonalSyncRead(store.database, (tx) =>
          tabs.resourceTabs(ownerId, tx, { limit: tabsMaxPerOwner }),
        );
        const rows = found.flatMap(({ id, tab, sessionId }) =>
          tab ? [{ id, tab, ...(sessionId ? { sessionId } : {}) }] : [],
        );
        return { revision, inventory: history.record(rows) };
      }),
      layout: sharedRead(async () => {
        const revision = resourceRevisions.get("tab-layout");
        const layout = await withPersonalSyncRead(store.database, (tx) =>
          tabs.resourceLayout(ownerId, tx, {
            after: 0,
            limit: tabsMaxPerOwner + tabGroupsMaxPerOwner,
          }),
        );
        return { revision, layout };
      }),
    };
  }

  async detail(
    ownerId: UserId,
    input: ResourceInput & { readonly kind: TabKind },
  ): Promise<ResourceDetail> {
    // Sharing a read never shares the right to it.
    await withPersonalSyncRead(this.#dependencies.store.database, (tx) =>
      authorizedSyncState(tx, ownerId),
    );
    let reads = this.#owners.get(ownerId);
    if (!reads) this.#owners.set(ownerId, (reads = this.reads(ownerId)));
    return input.kind === "tab"
      ? this.#rows(ownerId, input, reads)
      : this.#layout(ownerId, input, reads);
  }

  async #rows(ownerId: UserId, input: ResourceInput, reads: ReturnType<typeof this.reads>) {
    const cursor = readResourceCursor(ownerId, input);
    if (cursor) {
      // The rest of the inventory the read began with, whatever changed since.
      const inventory = cursor.state === undefined ? undefined : reads.history.at(cursor.state);
      if (!inventory) return resourceConflict();
      const rest = inventory.rows.filter(({ id }) => id > cursor.after);
      return resourcePage(ownerId, input, cursor.revision, rest, rowData, inventory);
    }
    const { inventory, revision } = await reads.rows();
    if (input.id !== undefined) {
      const row = inventory.rows.filter(({ id }) => id === input.id);
      return resourcePage(ownerId, input, revision, row, rowData);
    }
    const changes =
      input.since === undefined ? undefined : reads.history.changes(input.since, inventory);
    if (
      changes &&
      changes.changed.length <= personalResourceChangesMaxRows &&
      changes.removed.length <= personalResourceChangesMaxRows
    ) {
      const answer = {
        revision,
        data: rowData(changes.changed, true),
        next: null,
        state: inventory.state,
        removed: changes.removed,
      };
      if (fitsResourcePage(answer)) return PersonalResourceDetailSchema.parse(answer);
    }
    return resourcePage(ownerId, input, revision, inventory.rows, rowData, inventory);
  }

  async #layout(ownerId: UserId, input: ResourceInput, reads: ReturnType<typeof this.reads>) {
    const cursor = readResourceCursor(ownerId, input);
    const { layout, revision } = await reads.layout();
    if (cursor && cursor.revision !== revision) return resourceConflict();
    const after = Number(cursor?.after ?? 0);
    const items = layout.entries.flatMap(({ ordinal, item }) =>
      ordinal > after && (input.id === undefined || holds(item, input.id))
        ? [{ id: String(ordinal), item }]
        : [],
    );
    return resourcePage(
      ownerId,
      input,
      revision,
      items,
      (selected, complete) => ({
        kind: "tab-layout",
        tabs: {
          tabs: [],
          layout: { revision: layout.revision, items: selected.map(({ item }) => item) },
          complete,
        },
      }),
      // An item is little more than an ID: a whole layout is one page, not ten.
      { maxRows: items.length },
    );
  }
}
