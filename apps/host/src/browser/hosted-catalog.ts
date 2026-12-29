import {
  OpensteerError,
  type RunnerId,
  type UserId,
  type TabId,
  type TabOpenedBy,
  type DeviceId,
  type BrowserProfileId,
  type BrowserSessionId,
  type EnvironmentId,
} from "@opensteer/core";
import {
  createBrowserSessionId,
  hostedIdentity,
  hostedTabId,
  type HostedHint,
  type BrowserPlacement,
} from "@opensteer/protocol";
import { OpensteerStore, TabStore, type TabRecord, type TabWrite } from "@opensteer/database";

/** What a cloud browser's profile is called until the person names it. */
export const hostedProfileName = "Cloud Computer";
export type GuestTarget = HostedHint["tabs"][number] & {
  targetId: string;
  favicon?: string | null | undefined;
};
function stale(): never {
  throw new OpensteerError({ code: "conflict", message: "This browser page has changed." });
}

// A placement refresh may discover several browsers, even for concurrent orders.
// Only the exact ID returned for this Home's ordinary order is exempt on first import.
const orders = new WeakMap<OpensteerStore, Set<{ ownerId: UserId; browserId: string }>>();

export async function takeInOrderedBrowser(
  home: HostedCatalog,
  browserId: string,
  refresh: () => Promise<void>,
) {
  const pending = orders.get(home.store) ?? new Set<{ ownerId: UserId; browserId: string }>();
  orders.set(home.store, pending);
  const order = { ownerId: home.ownerId, browserId };
  pending.add(order);
  try {
    await refresh();
  } finally {
    pending.delete(order);
  }
}

export class HostedCatalog {
  readonly store: OpensteerStore;
  readonly browserId: string;
  readonly ownerId: UserId;
  readonly runnerId: RunnerId;
  readonly computerId: DeviceId;
  readonly profileId: BrowserProfileId;
  /** Kept with each page. A renamed profile's next pages carry its new name. */
  profileName: string;
  readonly sessionId: BrowserSessionId;
  readonly placement: BrowserPlacement;
  readonly tabs: TabStore;
  readonly #targets = new Map<TabId, { targetId: string; documentId: string | undefined }>();
  readonly #readers = new Set<() => Promise<void>>();
  readonly #superseded = new Map<TabId, Set<string>>();
  #applying = Promise.resolve();
  readonly #changed: (ids: TabId[], closed: TabId[], person: boolean) => void;

  private constructor(input: {
    store: OpensteerStore;
    browserId: string;
    ownerId: UserId;
    runnerId: RunnerId;
    computerId: DeviceId;
    profileId: BrowserProfileId;
    profileName: string;
    sessionId: BrowserSessionId;
    environmentIds: EnvironmentId[];
    changed: (ids: TabId[], closed: TabId[], person: boolean) => void;
  }) {
    const {
      store,
      browserId,
      ownerId,
      runnerId,
      computerId,
      profileId,
      profileName,
      sessionId,
      environmentIds,
      changed,
    } = input;
    this.store = store;
    this.browserId = browserId;
    this.ownerId = ownerId;
    this.runnerId = runnerId;
    this.computerId = computerId;
    this.profileId = profileId;
    this.profileName = profileName;
    this.sessionId = sessionId;
    this.tabs = new TabStore(store.database);
    this.#changed = changed;
    this.placement = {
      kind: "runner",
      available: true,
      environmentIds,
      runnerId,
      label: "Cloud Computer",
      runtimeId: null,
      hosted: { browserId, computerId, profileId },
    };
  }

  /** Undefined for a browser whose profile the person deleted: that one never comes back. */
  static async create(
    store: OpensteerStore,
    browserId: string,
    ownerId: UserId,
    runnerId: RunnerId,
    environmentIds: EnvironmentId[],
    changed: (ids: TabId[], closed: TabId[], person: boolean) => void,
    /** The Account's name for it. */
    name?: string,
  ) {
    const db = store.database;
    const computerId = await store.requireSelfDeviceId(runnerId);
    const returned = await store.returnHostedBrowserProfile({ browserId, ownerId, runnerId });
    if (returned === "deleted") return undefined;
    const profile =
      returned ??
      (await store.createBrowserProfile({
        name: name ?? hostedProfileName,
        ownerId,
        homeRunnerId: runnerId,
        idempotencyKey: "hosted:" + browserId,
        hostedBrowserId: browserId,
        orderedBrowserId: [...(orders.get(store) ?? [])].find(
          (order) => order.ownerId === ownerId && order.browserId === browserId,
        )?.browserId,
      }));
    await db
      .updateTable("browserProfiles")
      .set({ hostedBrowserId: browserId, ...(name ? { hostedName: profile.name } : {}) })
      .where("id", "=", profile.id)
      .where("hostedBrowserId", "is", null)
      .execute();
    const placementKey = "hosted:" + browserId;
    const active = await db
      .selectFrom("browserSessions")
      .select(["id", "state"])
      .where("placementKey", "=", placementKey)
      .where("runnerId", "=", runnerId)
      .where("profileId", "=", profile.id)
      .where("state", "in", ["starting", "ready"])
      .executeTakeFirst();
    const sessionId = active?.id ?? createBrowserSessionId();
    if (!active)
      await store.createBrowserSession({
        id: sessionId,
        ownerId,
        runnerId,
        profileId: profile.id,
        origin: "agent",
        opener: { kind: "person", userId: ownerId },
        hostedBrowserId: browserId,
        placementKey,
        runtimeId: placementKey,
      });
    if (active?.state !== "ready")
      await store.transitionBrowserSession({ sessionId, state: "ready" });
    return new HostedCatalog({
      store,
      browserId,
      ownerId,
      runnerId,
      computerId,
      sessionId,
      profileId: profile.id,
      profileName: profile.name,
      environmentIds,
      changed,
    });
  }
  id(guestId: string) {
    return hostedTabId(this.browserId, guestId);
  }
  owns(row: TabRecord | TabWrite) {
    return (
      row.ownerId === this.ownerId &&
      row.profileId === this.profileId &&
      row.computerId === this.computerId &&
      hostedIdentity(row.id)?.browserId === this.browserId
    );
  }
  async binding(id: TabId) {
    const row = await this.store.database
      .selectFrom("hostedBrowserTabs as b")
      .innerJoin("personalTabs as t", "t.id", "b.tabId")
      .select(["b.guestId", "b.documentId", "t.url", "t.title", "t.pageBinding"])
      .where("b.browserId", "=", this.browserId)
      .where("b.ownerId", "=", this.ownerId)
      .where("b.tabId", "=", id)
      .where("b.closed", "=", false)
      .where("t.ownerId", "=", this.ownerId)
      .where("t.profileId", "=", this.profileId)
      .where("t.computerId", "=", this.computerId)
      .where("t.closedAt", "is", null)
      .executeTakeFirst();
    if (!row || row.pageBinding?.sessionId !== this.sessionId || row.pageBinding.surfaceId !== id)
      stale();
    return row;
  }
  async watch(id: TabId) {
    return (await this.binding(id)).guestId;
  }
  async target(id: TabId, documentId?: string) {
    const row = await this.binding(id);
    if (documentId !== undefined && row.documentId !== documentId) stale();
    return this.#targets.get(id)?.targetId ?? stale();
  }
  observeTargets(refresh: () => Promise<void>) {
    this.#readers.add(refresh);
    return () => {
      this.#readers.delete(refresh);
    };
  }
  async hint(hint: HostedHint) {
    if (hint.browserId !== this.browserId) stale();
    // A different id may also be a real navigation. Consult the existing
    // connection once for the batch, outside the database and catalog queue.
    const reader = this.#readers.values().next().value;
    if (
      reader &&
      hint.tabs.some((t) => {
        const target = this.#targets.get(this.id(t.id));
        return target?.documentId && target.documentId !== t.documentId;
      })
    )
      await reader();
    return this.#queue(hint);
  }
  #queue(hint: HostedHint, openedBy?: ReadonlyMap<string, TabOpenedBy>, targets?: GuestTarget[]) {
    // Publish the binding and its ordering evidence together, before a
    // second observation (possibly from a different connection) can run.
    const next = this.#applying.then(() => this.#apply(hint, openedBy, targets));
    this.#applying = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  async #apply(
    hint: HostedHint,
    openedBy?: ReadonlyMap<string, TabOpenedBy>,
    targets?: GuestTarget[],
  ) {
    if (hint.browserId !== this.browserId) stale();
    const result = await this.tabs.syncHosted({
      ownerId: this.ownerId,
      computerId: this.computerId,
      profileId: this.profileId,
      profileName: this.profileName,
      sessionId: this.sessionId,
      lineageId: this.sessionId,
      hint,
      // Back may restore an old document. Accept it only from a window that
      // saw the intervening page, and never over a live guest reader.
      staleFrame: (id, documentId, fromCurrent) =>
        (this.#readers.size > 0 && this.#targets.has(id)) ||
        (!fromCurrent && this.#superseded.get(id)?.has(documentId) === true),
      ...(openedBy ? { openedBy } : {}),
    });
    if (targets) {
      const live = new Set(result.tabIds);
      for (const tab of targets) {
        const id = this.id(tab.id);
        if (live.has(id))
          this.#targets.set(id, { targetId: tab.targetId, documentId: tab.documentId });
      }
    }
    for (const [id, previous] of result.replaced) {
      const retired = this.#superseded.get(id) ?? new Set<string>();
      retired.add(previous);
      this.#superseded.set(id, retired);
    }
    for (const id of [...result.closeTabIds, ...result.released]) {
      this.#targets.delete(id);
      this.#superseded.delete(id);
    }
    if (result.changed.length)
      this.#changed(result.changed, [...result.newlyClosed, ...result.released], !openedBy);
    return result;
  }
  async targets(
    tabs: GuestTarget[],
    closed: string[] = [],
    openedBy?: ReadonlyMap<string, TabOpenedBy>,
  ) {
    const icons: NonNullable<HostedHint["icons"]> = [];
    for (const { id, favicon } of tabs)
      if (favicon !== undefined) icons.push({ favicon, tabs: [{ id, previous: null }] });
    await this.#queue(
      { browserId: this.browserId, tabs, closed, visits: [], icons },
      openedBy ?? new Map(),
      tabs,
    );
  }
}
