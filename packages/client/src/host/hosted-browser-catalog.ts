import {
  tabPosition,
  TabIdSchema,
  TabSchema,
  type Tab,
  type TabId,
  type ClosedPosition,
} from "@opensteer/core";
import type { HostedBrowserTab } from "@opensteer/protocol/hosted-browser";
import type { HostClient, HostedBrowserPlacement } from "./client.js";
import {
  hostedTabId,
  type HostedBrowserHome,
  type HostedHint,
  type HostedVisit,
} from "./hosted-browser-home.js";
import { rawSnapshot } from "./host-snapshot-store.js";

/** Only person frames write. Never interpret a partial list or an initial attach as a deletion. */
export class HostedBrowserCatalog {
  readonly #client: HostClient;
  readonly #placement: HostedBrowserPlacement;
  readonly #home: HostedBrowserHome;
  readonly #stop = new AbortController();
  readonly #documents = new Map<string, string>();
  readonly #onConfirmed: () => void;
  #current: HostedHint["tabs"] = [];
  #pictures = new Map<string, string>();
  readonly #sent = new Map<string, string>();
  #closed = new Set<string>();
  #personClosed = new Set<string>();
  #visits = new Map<string, HostedVisit>();
  #restores = new Map<string, string>();
  #dirty = false;
  #retryMs = 1000;
  #syncing: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  constructor(
    client: HostClient,
    placement: HostedBrowserPlacement,
    home: HostedBrowserHome,
    onConfirmed: () => void,
  ) {
    this.#onConfirmed = onConfirmed;
    this.#client = client;
    this.#placement = placement;
    this.#home = home;
  }
  // A frame commit can precede the Home row, even with no address or title change.
  // Only offer that exact page to the composer after Home has accepted its hint.
  confirmed(id: string, documentId: string) {
    return this.#documents.get(id) === documentId;
  }
  dispose() {
    this.#documents.clear();
    this.#stop.abort();
    clearTimeout(this.#timer);
    this.#visits.clear();
    this.#pictures.clear();
    this.#sent.clear();
    this.#closed.clear();
    this.#personClosed.clear();
    this.#restores.clear();
    this.#current = [];
  }
  visit(visit: HostedVisit) {
    this.#visits.set(visit.visitId, visit);
    this.queue();
  }
  project(
    rows: readonly HostedBrowserTab[],
    closed: string[],
    reopened?: HostedHint["reopened"],
    reopenAt?: ClosedPosition,
    personClosed?: string,
  ) {
    const { computerId, profileId, browserId } = this.#placement;
    const host = rawSnapshot(this.#client.getSnapshot());
    const machine = host.machines.find((m) => m.id === computerId);
    const profile = host.browserProfiles.find((p) => p.id === profileId);
    const stamp = new Date().toISOString();
    for (const id of closed) {
      this.#documents.delete(id);
      this.#closed.add(id);
      this.#sent.delete(id);
      const tabId = hostedTabId(browserId, id);
      if (personClosed === id) this.#personClosed.add(id);
      if (personClosed !== id && host.tabs.strip.pinned.includes(tabId))
        this.#client.patchLocalTab(tabId, { state: "asleep", loading: false, pendingUrl: null });
      else this.#client.markLocalClosed(tabId);
    }
    let replaces: TabId | undefined;
    if (reopened) {
      this.#restores.set(reopened.id, reopened.from);
      const from = TabIdSchema.parse(reopened.from);
      if (host.tabs.get(from)?.state === "asleep") {
        reopenAt = tabPosition(host.tabs.layout.items, from);
        replaces = from;
      }
    }
    const previousRows = this.#current;
    const beforeIcons = this.#pictures;
    this.#pictures = host.browserPlacements?.some((p) => p.hostedIcons)
      ? new Map(rows.map((row) => [row.id, row.icon]))
      : new Map();
    this.#current = rows.map((row) => {
      const { id, title, openerId, documentId } = row;
      const tabId = hostedTabId(browserId, id);
      const previous = host.tabs.get(tabId);
      const url = (row.committedUrl || row.url || "about:blank").slice(0, 16384);
      const name = title.slice(0, 1024);
      const changes = {
        title: name,
        url,
        ...(row.loading === undefined ? {} : { loading: row.loading }),
        ...(row.pendingUrl === undefined
          ? {}
          : { pendingUrl: row.pendingUrl.slice(0, 16384) || null }),
      };
      // A list may have inserted this row before its create receipt.
      // Only the receipt can associate it with the old pin.
      if (previous && reopened?.id === id && reopenAt) {
        this.#client.upsertLocalTab(
          { ...previous, ...changes, updatedAt: stamp },
          { reopenAt, replaces },
        );
      } else if (!previous) {
        const tab = TabSchema.parse({
          tabId,
          kind: "page",
          computer: { computerId, name: machine?.name.slice(0, 200) ?? "Cloud Computer" },
          groupId: null,
          state: "open",
          openedBy: "person",
          usedBy: [],
          createdAt: stamp,
          updatedAt: stamp,
          profile: { profileId, name: profile?.name.slice(0, 200) ?? "Browser" },
          ...changes,
        });
        this.#client.upsertLocalTab(
          tab,
          reopened?.id === id && reopenAt
            ? { reopenAt, replaces }
            : openerId
              ? { afterTabId: hostedTabId(browserId, openerId) }
              : undefined,
        );
      } else if (
        previous.title !== name ||
        previous.url !== url ||
        (row.loading !== undefined && row.loading !== previous.loading) ||
        (row.pendingUrl !== undefined && (row.pendingUrl || null) !== previous.pendingUrl)
      ) {
        this.#client.patchLocalTab(tabId, { ...changes, updatedAt: stamp });
      }
      return { id, title: name, url, openerId, ...(documentId ? { documentId } : {}) };
    });
    if (
      reopened ||
      closed.length ||
      previousRows.length !== this.#current.length ||
      this.#current.some((row, index) => {
        const before = previousRows[index];
        return (
          !before ||
          before.id !== row.id ||
          beforeIcons.get(row.id) !== this.#pictures.get(row.id) ||
          before.title !== row.title ||
          before.url !== row.url ||
          before.documentId !== row.documentId ||
          before.openerId !== row.openerId
        );
      })
    )
      this.queue();
  }
  private queue() {
    this.#dirty = true;
    if (!this.#timer) void this.flush();
  }
  // A group close must follow the hint that removed its confirmed guest pages.
  // Wait for the current write, never for an unbounded series of retries.
  flush() {
    if (this.#dirty && !this.#syncing) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#syncing = Promise.resolve().then(() => this.sync());
    }
    return this.#syncing;
  }
  private async sync() {
    const browserId = this.#placement.browserId;
    try {
      while (this.#dirty && !this.#stop.signal.aborted) {
        this.#dirty = false;
        const tabs = this.#current;
        const pictures = this.#pictures;
        const closed = [...this.#closed],
          visits = [...this.#visits.values()];
        const restores = new Map(this.#restores);
        // A hint names at most one restore and must carry its new page in
        // that same batch, including when several replies arrive together.
        let offset = 0;
        for (let i = 0; ; i++) {
          const start = offset;
          let reopened: HostedHint["reopened"];
          // Stay below the Home's 1 MiB request limit. Count a repeated
          // picture once, however many rows name it.
          const icons = new Map<string, NonNullable<HostedHint["icons"]>[number]>();
          let pictureBytes = 0;
          while (offset < tabs.length && offset - start < 500) {
            const id = tabs[offset]!.id;
            const from = restores.get(id);
            if (from && reopened) break;
            const icon = pictures.get(id);
            if (icon !== undefined && icon !== (this.#sent.get(id) ?? "")) {
              if (!icons.has(icon)) {
                if (pictureBytes + icon.length > 384 * 1024) break;
                pictureBytes += icon.length;
                icons.set(icon, { favicon: icon || null, tabs: [] });
              }
              const previous =
                this.#client.getSnapshot().tabs.get(hostedTabId(browserId, id))?.iconRef ?? null;
              icons.get(icon)!.tabs.push({ id, previous });
            }
            if (from) reopened = { from, id };
            offset++;
          }
          const batch = closed.slice(i * 500, (i + 1) * 500);
          const rows = tabs.slice(start, offset).map((tab) => {
            const previousDocumentId = this.#documents.get(tab.id);
            return pictures.has(tab.id) &&
              previousDocumentId &&
              tab.documentId &&
              previousDocumentId !== tab.documentId
              ? { ...tab, previousDocumentId }
              : tab;
          });
          const personClosed = batch.filter((id) => this.#personClosed.has(id));
          const result = await this.#home.hint(
            {
              browserId,
              tabs: rows,
              ...(icons.size ? { icons: [...icons.values()] } : {}),
              closed: batch,
              ...(personClosed.length ? { personClosed } : {}),
              visits: visits.slice(i * 500, (i + 1) * 500),
              ...(reopened ? { reopened } : {}),
            },
            this.#stop.signal,
          );
          if (this.#stop.signal.aborted) return;
          this.#client.getSnapshot().tabs.applyLocalSync(
            { ...result, tabs: result.tabs as Tab[] },
            batch.map((id) => hostedTabId(browserId, id)),
          );
          const accepted = new Set(result.tabs.map((tab) => tab.tabId));
          let changed = false;
          for (const { id, documentId } of rows) {
            if (!this.#closed.has(id) && accepted.has(hostedTabId(browserId, id)))
              this.#sent.set(id, pictures.get(id) ?? "");
            if (
              documentId &&
              !this.#closed.has(id) &&
              accepted.has(hostedTabId(browserId, id)) &&
              !this.confirmed(id, documentId)
            ) {
              this.#documents.set(id, documentId);
              changed = true;
            }
          }
          if (changed) this.#onConfirmed();
          if (offset === tabs.length && (i + 1) * 500 >= Math.max(visits.length, closed.length))
            break;
        }
        this.#retryMs = 1000;
        for (const id of closed) {
          this.#closed.delete(id);
          this.#personClosed.delete(id);
        }
        for (const v of visits) this.#visits.delete(v.visitId);
        for (const [id] of restores) this.#restores.delete(id);
      }
    } catch {
      if (!this.#stop.signal.aborted) {
        this.#dirty = true;
        this.#timer = setTimeout(() => void this.flush(), this.#retryMs);
        this.#retryMs = Math.min(30000, 2 * this.#retryMs);
      }
    } finally {
      this.#syncing = undefined;
    }
  }
}
