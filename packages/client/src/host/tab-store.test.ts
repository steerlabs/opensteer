import { TabSchema, createId, type Tab, type TabLayout } from "@opensteer/core";
import { TabLocalSyncResultSchema, type TabStream } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { placeByKey, placeList, placeOf } from "./places.js";
import { outboxUrl } from "./tab-outbox.js";
import { SavedTabsSchema, TabStore, type SavedTabs } from "./tab-store.js";
import { tabSuccessor } from "./tab-strip.js";
import { createTabsClient } from "./tabs-client.js";

const computer = { computerId: createId("runner"), name: "Studio Mac" };
const at = "2026-11-15T12:00:00.000Z";
function tab(tabId: string, title = tabId, extra: Partial<Tab> = {}): Tab {
  return TabSchema.parse({
    tabId,
    kind: "page",
    title,
    computer,
    groupId: null,
    state: "open",
    openedBy: "person",
    usedBy: [],
    createdAt: at,
    updatedAt: at,
    url: `https://${tabId}.example/`,
    profile: null,
    ...extra,
  });
}
const layout = (revision: number, ...ids: string[]): TabLayout => ({
  revision,
  items: ids.map((tabId) => ({ kind: "tab", tabId: tabId as Tab["tabId"] })),
});
const begin = (generation = "g1", prefix?: number): TabStream =>
  prefix === undefined ? { op: "begin", generation } : { op: "begin", generation, prefix };

describe("TabStore", () => {
  it.each([false, true])(
    "replaces a sleeping pin in one strip update (already listed %s)",
    (listed) => {
      const store = new TabStore();
      const pin = tab("old", "Saved", { state: "asleep" });
      const other = tab("other");
      const fresh = tab("new");
      const tabs = listed ? [pin, other, fresh] : [pin, other];
      const layout = {
        revision: 1,
        items: tabs.map(({ tabId }) => ({
          kind: "tab" as const,
          tabId,
          pinned: tabId === pin.tabId,
        })),
      };
      store.seed({ complete: true, tabs, layout });
      const before = store.strip;
      const updates: string[][] = [];
      store.subscribe(() => updates.push([...store.strip.ordered]));
      store.upsertLocalTab(fresh, {
        replaces: pin.tabId,
        reopenAt: { groupId: null, beforeTabId: null, pinned: true },
      });
      expect(updates).toEqual([[fresh.tabId, other.tabId]]);
      expect(tabSuccessor(before, store.strip, pin.tabId)).toBe(fresh.tabId);
      const after = store.strip;
      store.markLocalClosed(fresh.tabId);
      expect(tabSuccessor(after, store.strip, fresh.tabId)).toBe(other.tabId);
      expect(tabSuccessor(before, store.strip, pin.tabId)).toBe(other.tabId);
    },
  );
  it("carries the restore anchor to the first guest row without changing the Home group", async () => {
    const store = new TabStore();
    const groupId = createId("tabGroup");
    const a = tab("a", "First", { groupId });
    const original = {
      revision: 1,
      items: [
        {
          kind: "group" as const,
          group: {
            groupId,
            name: "Test",
            color: "blue" as const,
            collapsed: false,
            tabIds: [a.tabId],
          },
        },
      ],
    };
    store.seed({ tabs: [a], layout: original, complete: true });
    const old = tab("hbt:cloud:old", "Previous", { url: "https://example.org/" });
    const reopenAt = { groupId, beforeTabId: a.tabId };
    const client = createTabsClient({
      store,
      dispatch: async () => ({ type: "tab.reopen", tab: old, layout: original, reopenAt }),
    });
    const restored = await client.reopenTab();
    expect(restored.reopenAt).toEqual(reopenAt);
    expect(store.get(old.tabId)).toBeUndefined();
    const replacement = tab("hbt:cloud:replacement", "Restored", { url: "https://example.org/" });
    client.upsertLocalTab(replacement, { reopenAt: restored.reopenAt });
    expect(store.strip.ordered).toEqual([replacement.tabId, a.tabId]);
    expect(store.get(replacement.tabId)?.groupId).toBe(groupId);
    expect(original.items[0]!.group.tabIds).toEqual([a.tabId]);
    expect(store.layout.revision).toBe(1);
  });

  it("completes the bootstrap prefix from the stream and then patches one row in place", () => {
    const store = new TabStore();
    const a = tab("a");
    store.seed({ tabs: [a], layout: layout(1, "a", "b"), complete: false });
    expect(store.syncing).toBe(true);
    expect(store.strip.ordered).toEqual(["a"]);
    expect(store.apply(begin("g1", 1))).toBe("staged");
    expect(store.apply({ op: "rows", rows: [tab("b")] })).toBe("staged");
    expect(
      store.apply({ op: "end", revision: 0, count: 2, meta: { layout: layout(1, "a", "b") } }),
    ).toBe("applied");
    expect(store.complete).toBe(true);
    expect(store.syncing).toBe(false);
    expect(store.strip.ordered).toEqual(["a", "b"]);

    const strip = store.strip;
    const b = store.get(b_id())!;
    const onA = vi.fn();
    const onB = vi.fn();
    const onStructure = vi.fn();
    store.subscribeTab(a.tabId, onA);
    store.subscribeTab(b.tabId, onB);
    store.subscribeStructure(onStructure);
    store.apply({
      op: "change",
      generation: "g1",
      base: 0,
      revision: 1,
      update: [{ tabId: a.tabId, title: "Renamed" }],
    });
    expect(store.get(a.tabId)?.title).toBe("Renamed");
    expect(store.get(b.tabId)).toBe(b);
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();
    expect(onStructure).not.toHaveBeenCalled();
    expect(store.strip).toBe(strip);
  });

  it("never lets a late command answer put back a tab the stream closed", () => {
    const store = new TabStore();
    store.seed({ tabs: [tab("a"), tab("b")], layout: layout(4, "a", "b"), complete: true });
    store.apply(begin());
    store.apply({ op: "rows", rows: [tab("a"), tab("b")] });
    store.apply({ op: "end", revision: 0, count: 2, meta: { layout: layout(4, "a", "b") } });
    store.apply({
      op: "change",
      generation: "g1",
      base: 0,
      revision: 1,
      remove: ["b"],
      meta: { layout: layout(5, "a") },
    });
    // tab.open for b committed at revision 4 and answered after the close streamed.
    store.applyCommand({ layout: layout(4, "a", "b"), tabs: [tab("b")] });
    expect(store.get(b_id())).toBeUndefined();
    expect(store.strip.ordered).toEqual(["a"]);
    // Nor can an older command's answer undo a newer command's close that answered first.
    store.applyCommand({ layout: layout(6, "a", "c"), tabs: [tab("c")] });
    store.applyCommand({ layout: layout(8, "a") });
    store.applyCommand({ layout: layout(7, "c", "a"), tabs: [tab("c", "Moved")] });
    expect(store.get(tab("c").tabId)).toBeUndefined();
    expect(store.strip.ordered).toEqual(["a"]);
    expect(store.layout.revision).toBe(8);
  });

  it("shows a command answer ahead of the stream until the stream reaches it", () => {
    const store = new TabStore();
    store.seed({ tabs: [tab("a")], layout: layout(1, "a"), complete: true });
    store.apply(begin());
    store.apply({ op: "rows", rows: [tab("a")] });
    store.apply({ op: "end", revision: 0, count: 1, meta: { layout: layout(1, "a") } });
    store.applyCommand({ layout: layout(2, "a", "c"), tabs: [tab("c", "Opened")] });
    expect(store.strip.ordered).toEqual(["a", "c"]);
    store.applyCommand({ layout: layout(3, "c") });
    expect(store.strip.ordered).toEqual(["c"]);
    expect(store.get(tab("a").tabId)).toBeUndefined();
    store.apply({
      op: "change",
      generation: "g1",
      base: 0,
      revision: 1,
      add: [tab("c", "Streamed")],
      meta: { layout: layout(2, "a", "c") },
    });
    // The stream is still behind the close answer at 3.
    expect(store.strip.ordered).toEqual(["c"]);
    expect(store.get(tab("c").tabId)?.title).toBe("Streamed");
    store.apply({
      op: "change",
      generation: "g1",
      base: 1,
      revision: 2,
      remove: ["a"],
      meta: { layout: layout(3, "c") },
    });
    expect(store.strip.ordered).toEqual(["c"]);
    expect(store.layout.revision).toBe(3);
  });

  it("asks for a fresh stream on a gap and keeps rows until the reset lands", () => {
    const store = new TabStore();
    store.seed({ tabs: [tab("a")], layout: layout(1, "a"), complete: true });
    store.apply(begin());
    store.apply({ op: "rows", rows: [tab("a")] });
    store.apply({ op: "end", revision: 0, count: 1, meta: { layout: layout(1, "a") } });
    expect(
      store.apply({ op: "change", generation: "g1", base: 3, revision: 4, remove: ["a"] }),
    ).toBe("resync");
    expect(store.syncing).toBe(true);
    expect(store.strip.ordered).toEqual(["a"]);
    store.apply(begin("g2"));
    store.apply({ op: "rows", rows: [tab("b")] });
    store.apply({ op: "end", revision: 0, count: 1, meta: { layout: layout(2, "b") } });
    expect(store.syncing).toBe(false);
    expect(store.strip.ordered).toEqual(["b"]);
  });

  it("restarts cleanly after a disconnect", () => {
    const store = new TabStore();
    store.seed({ tabs: [tab("a")], layout: layout(1, "a"), complete: true });
    store.apply(begin());
    store.apply({ op: "rows", rows: [tab("a")] });
    store.apply({ op: "end", revision: 0, count: 1, meta: { layout: layout(1, "a") } });
    store.disconnected();
    expect(store.syncing).toBe(true);
    // A frame of the dead stream never applies.
    expect(
      store.apply({ op: "change", generation: "g1", base: 0, revision: 1, remove: ["a"] }),
    ).toBe("staged");
    expect(store.get(tab("a").tabId)).toBeDefined();
    store.apply(begin("g2"));
    store.apply({ op: "rows", rows: [tab("a"), tab("b")] });
    store.apply({ op: "end", revision: 0, count: 2, meta: { layout: layout(2, "a", "b") } });
    expect(store.strip.ordered).toEqual(["a", "b"]);
  });

  it("keeps live pages through a partial inventory until a complete read confirms removal", () => {
    const store = new TabStore();
    const a = tab("a");
    const b = tab("b");
    store.seed({ tabs: [a, b], layout: layout(1, "a", "b"), complete: true });
    store.patchLocalTab(b.tabId, { progress: 0.75 });
    const changed = vi.fn();
    store.subscribeTab(b.tabId, changed);
    store.disconnected();
    store.replaceRows([a], false);
    expect(store.get(b.tabId)?.progress).toBe(0.75);
    expect(store.strip.ordered).toEqual(["a", "b"]);
    expect(changed).not.toHaveBeenCalled();
    store.replaceRows([a], true);
    expect(store.get(b.tabId)).toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
  });

  it("heads the list with a tab this device opens from a pin, and tells of a pin alone", () => {
    const store = new TabStore();
    const [a, b] = [tab("a"), tab("b")];
    const pinned: TabLayout = {
      items: [
        { kind: "tab", pinned: true, tabId: a.tabId },
        { kind: "tab", tabId: b.tabId },
      ],
      revision: 6,
    };
    store.seed({ tabs: [a, b], layout: layout(5, "a", "b"), complete: true });
    const changed = vi.fn();
    store.subscribeStructure(changed);
    // The same tabs in the same order: only that one of them is a pin now.
    store.replaceLayout(pinned);
    expect(changed).toHaveBeenCalledOnce();
    expect(store.strip.pinned).toEqual(["a"]);
    store.upsertLocalTab(tab("bsf_local1"), { afterTabId: a.tabId });
    expect(store.strip.pinned).toEqual(["a"]);
    expect(store.strip.ordered).toEqual(["a", "bsf_local1", "b"]);
  });

  it("projects local provisional tabs at 0 ms without mutating layout.revision and merges cleanly on Host confirmation", () => {
    const store = new TabStore();
    const a = tab("a");
    const b = tab("b");
    store.seed({ tabs: [a, b], layout: layout(5, "a", "b"), complete: true });
    store.apply(begin());
    store.apply({ op: "rows", rows: [a, b] });
    store.apply({ op: "end", revision: 0, count: 2, meta: { layout: layout(5, "a", "b") } });

    const local = tab("bsf_local1", "New Tab", {
      url: "https://docs.example/",
      loading: true,
      pendingUrl: "https://docs.example/",
      progress: 0.25,
      residency: "starting",
      security: "https",
    });
    const onStructure = vi.fn();
    store.subscribeStructure(onStructure);

    // 0 ms projection right after `a`, keeping Host layout.revision untouched at 5.
    store.upsertLocalTab(local, { afterTabId: a.tabId });
    expect(store.layout.revision).toBe(5);
    expect(store.strip.ordered).toEqual(["a", "bsf_local1", "b"]);
    expect(store.get(local.tabId)?.loading).toBe(true);
    expect(store.isLocalProvisional(local.tabId)).toBe(true);
    expect(onStructure).toHaveBeenCalledTimes(1);

    // Survives disconnect, reconnect before Host sees it, and replaceLayout.
    store.disconnected();
    expect(store.strip.ordered).toEqual(["a", "bsf_local1", "b"]);
    expect(store.replaceLayout(layout(5, "a", "b"))).toBe(true);
    expect(store.strip.ordered).toEqual(["a", "bsf_local1", "b"]);
    expect(store.isLocalProvisional(local.tabId)).toBe(true);

    // Local navigation patch while still provisional does not flicker when Host confirms earlier URL.
    store.patchLocalTab(local.tabId, {
      title: "Guide",
      url: "https://docs.example/guide",
      loading: false,
      pendingUrl: null,
      progress: 1,
      residency: "live",
    });
    expect(store.get(local.tabId)).toMatchObject({
      title: "Guide",
      url: "https://docs.example/guide",
      loading: false,
      progress: 1,
    });

    // Host stream confirms the tab at revision 6 with the initial URL/title: provisional insert clears,
    // while the newer local patch remains in effect without flickering back to stale Host values.
    store.apply(begin("g2"));
    store.apply({ op: "rows", rows: [a, local, b] });
    store.apply({
      op: "end",
      revision: 0,
      count: 3,
      meta: { layout: layout(6, "a", "bsf_local1", "b") },
    });
    expect(store.layout.revision).toBe(6);
    expect(store.isLocalProvisional(local.tabId)).toBe(false);
    expect(store.strip.ordered).toEqual(["a", "bsf_local1", "b"]);
    expect(store.get(local.tabId)?.url).toBe("https://docs.example/guide");

    // Once Host catches up to the local URL/title, patch keys prune cleanly.
    const confirmedLocal = tab("bsf_local1", "Guide", {
      url: "https://docs.example/guide",
      loading: false,
      pendingUrl: null,
      progress: 1,
      residency: "live",
      security: "https",
    });
    store.apply({
      op: "change",
      generation: "g2",
      base: 0,
      revision: 1,
      update: [confirmedLocal],
    });
    expect(store.get(local.tabId)).toMatchObject({
      title: "Guide",
      url: "https://docs.example/guide",
      progress: 1,
    });
  });

  it("removes locally closed tabs at 0 ms via markLocalClosed and drops stale local tabs on closeTabIds", async () => {
    const store = new TabStore();
    const a = tab("a");
    const b = tab("b");
    store.seed({ tabs: [a, b], layout: layout(3, "a", "b"), complete: true });
    store.apply(begin());
    store.apply({ op: "rows", rows: [a, b] });
    store.apply({ op: "end", revision: 0, count: 2, meta: { layout: layout(3, "a", "b") } });

    const onA = vi.fn();
    store.subscribeTab(a.tabId, onA);

    // Patching b does not spuriously notify a.
    store.patchLocalTab(b.tabId, {
      navigationError: {
        kind: "offline",
        code: "ERR_INTERNET_DISCONNECTED",
        failedUrl: "https://b.example/",
      },
      security: "error",
    });
    expect(onA).not.toHaveBeenCalled();
    expect(store.get(b.tabId)?.navigationError?.kind).toBe("offline");

    // Closing b locally removes it at 0 ms without bumping authoritative revision 3.
    store.markLocalClosed(b.tabId);
    expect(store.layout.revision).toBe(3);
    expect(store.strip.ordered).toEqual(["a"]);
    expect(store.get(b.tabId)).toBeUndefined();

    // Host confirms removal at revision 4.
    store.apply({
      op: "change",
      generation: "g1",
      base: 0,
      revision: 1,
      remove: [b.tabId],
      meta: { layout: layout(4, "a") },
    });
    expect(store.layout.revision).toBe(4);
    expect(store.strip.ordered).toEqual(["a"]);

    // TabsClient.syncLocalTabs marks Host-rejected closeTabIds closed at 0 ms.
    const stale = tab("bsf_stale_guest");
    const runnerId = createId("runner");
    const client = createTabsClient({
      store,
      dispatch: async (command) => {
        expect(command.type).toBe("tab.syncLocal");
        return {
          type: "tab.syncLocal",
          tabs: [a],
          layout: layout(5, "a"),
          closeTabIds: [stale.tabId],
        };
      },
    });
    client.upsertLocalTab(stale);
    expect(store.strip.ordered).toEqual(["a", stale.tabId]);
    const synced = await client.syncLocalTabs({
      runnerId,
      tabs: [{ tabId: stale.tabId, profileId: null, url: stale.url!, title: stale.title }],
    });
    expect(synced.closeTabIds).toEqual([stale.tabId]);
    expect(store.strip.ordered).toEqual(["a"]);
    expect(store.get(stale.tabId)).toBeUndefined();
    expect(store.pendingLocalCloseCount).toBe(0);
  });

  it("upserts a one-tab sync into 502 open tabs across two devices at the same layout revision", async () => {
    const store = new TabStore();
    const other = { computerId: createId("device"), name: "Phone" };
    const rows = Array.from({ length: 502 }, (_, i) =>
      tab("tab" + i, "Before", i >= 251 ? { computer: other } : {}),
    );
    const shared = layout(42, ...rows.map((row) => row.tabId));
    store.seed({ tabs: rows, layout: shared, complete: true });
    const changed = { ...rows[0]!, title: "After" };
    const client = createTabsClient({
      store,
      dispatch: async () => ({
        type: "tab.syncLocal",
        ...TabLocalSyncResultSchema.parse({ tabs: [changed], layout: shared, closeTabIds: [] }),
      }),
    });
    await client.syncLocalTabs({
      runnerId: createId("runner"),
      tabs: [{ tabId: changed.tabId, profileId: null, url: changed.url!, title: changed.title }],
    });
    expect(store.get(changed.tabId)?.title).toBe("After");
    expect(store.get(rows[501]!.tabId)).toBe(rows[501]);
    expect(store.rows.size).toBe(502);
    expect(store.strip.ordered).toHaveLength(502);
  });

  it("orders late sync answers against provisional tabs, reopened rows and older row reads", () => {
    const store = new TabStore();
    const first = tab("first");
    const local = tab("local");
    const saved = tab("saved");
    store.seed({ tabs: [first], layout: layout(1, "first"), complete: true });
    store.upsertLocalTab(local);
    store.applyLocalSync({ layout: layout(2, "first", "local"), tabs: [local], closeTabIds: [] });
    store.replaceRows([first], true);
    expect(store.get(local.tabId)).toBe(local);
    store.replaceCurrent({
      layout: layout(4, "first", "saved"),
      tabs: [first, saved],
      complete: true,
    });
    const offline = tab("offline");
    store.upsertLocalTab(offline);
    store.applyLocalSync({
      layout: layout(3, "first"),
      tabs: [],
      closeTabIds: [saved.tabId, offline.tabId],
    });
    expect(store.strip.ordered).toEqual(["first", "saved"]);
    expect(store.pendingLocalCloseCount).toBe(0);
  });

  it("keeps place snapshots stable across navigation patches and reprojects display changes", () => {
    const tabs = new TabStore();
    const row = tab("place");
    const source = { tabs, browserProfiles: [] };
    tabs.seed({ tabs: [row], layout: layout(1, row.tabId), complete: true });
    const before = placeByKey(source, row.tabId);
    const list = placeList(source);
    const patch = {
      progress: 0.6,
      pendingUrl: "https://next.test/",
      navigationError: {
        kind: "dns" as const,
        code: "net::ERR_NAME_NOT_RESOLVED",
        failedUrl: row.url!,
      },
      security: "error" as const,
    };
    tabs.patchLocalTab(row.tabId, patch);
    expect(placeOf({ ...row, ...patch }, [])).toBe(before);
    expect(placeByKey(source, row.tabId)).toBe(before);
    expect(placeList(source)).toBe(list);
    expect(tabs.get(row.tabId)?.progress).toBe(0.6);
    tabs.patchLocalTab(row.tabId, { title: "New title" });
    expect(placeByKey(source, row.tabId)).not.toBe(before);
    expect(placeList(source)[0]?.title).toBe("New title");
  });

  it("drains 200 offline-only close masks on acknowledgement or a newer complete snapshot", async () => {
    const store = new TabStore();
    const snapshot = { layout: layout(3), tabs: [], complete: true };
    store.seed(snapshot);
    const ids = Array.from({ length: 200 }, (_, i) => {
      const local = tab("offline" + i);
      store.upsertLocalTab(local);
      store.markLocalClosed(local.tabId);
      return local.tabId;
    });
    store.replaceCurrent(snapshot);
    expect(store.pendingLocalCloseCount).toBe(200);
    const client = createTabsClient({
      store,
      dispatch: async () => ({
        type: "tab.syncLocal",
        tabs: [],
        layout: snapshot.layout,
        closeTabIds: [],
      }),
    });
    await client.syncLocalTabs({
      runnerId: createId("runner"),
      tabs: [],
      closedTabIds: ids.slice(0, 100),
    });
    expect(store.pendingLocalCloseCount).toBe(100);
    store.replaceCurrent({ ...snapshot, layout: layout(4), complete: false });
    expect(store.pendingLocalCloseCount).toBe(100);
    store.replaceCurrent({ ...snapshot, layout: layout(4) });
    expect(store.pendingLocalCloseCount).toBe(0);
    expect(store.rows.size).toBe(0);
  });

  it("skips structural notifications and strip rebuilds on transient patches and short-circuits no-op patches", () => {
    const store = new TabStore();
    const a = tab("a");
    const b = tab("b");
    store.seed({ tabs: [a, b], layout: layout(3, "a", "b"), complete: true });
    store.apply(begin());
    store.apply({ op: "rows", rows: [a, b] });
    store.apply({ op: "end", revision: 0, count: 2, meta: { layout: layout(3, "a", "b") } });

    const initialStrip = store.strip;
    const onStructure = vi.fn();
    const onA = vi.fn();
    const onB = vi.fn();
    const onAny = vi.fn();
    store.subscribeStructure(onStructure);
    store.subscribeTab(a.tabId, onA);
    store.subscribeTab(b.tabId, onB);
    store.subscribe(onAny);

    const before = store.rows;
    // Transient navigation fields never trigger structural notifications or rebuild TabStrip.
    store.patchLocalTab(b.tabId, {
      loading: true,
      pendingUrl: "https://b.example/loading",
      progress: 0.25,
    });
    expect(onStructure).not.toHaveBeenCalled();
    expect(onA).not.toHaveBeenCalled();
    expect(onB).toHaveBeenCalledTimes(1);
    expect(onAny).toHaveBeenCalledTimes(1);
    expect(store.strip).toBe(initialStrip);

    expect(before.get(b.tabId)).toBe(b);
    const after = store.rows;
    expect(after.get(b.tabId)).toBe(store.get(b.tabId));
    // Exact no-op patch short-circuits completely (zero notifications, zero revision bump).
    const revAfterFirst = store.revision;
    store.patchLocalTab(b.tabId, {
      loading: true,
      pendingUrl: "https://b.example/loading",
      progress: 0.25,
    });
    expect(onB).toHaveBeenCalledTimes(1);
    expect(onAny).toHaveBeenCalledTimes(1);
    expect(store.revision).toBe(revAfterFirst);
    expect(store.rows).toBe(after);

    // Deep-equal structured fields (navigationError + 50-entry history) also short-circuit.
    const makeHistory = () => ({
      index: 49,
      entries: Array.from({ length: 50 }, (_, index) => ({
        index,
        url: `https://b.example/page-${index}`,
        title: `Page ${index}`,
      })),
    });
    const makeError = () => ({
      kind: "dns" as const,
      code: "ERR_NAME_NOT_RESOLVED",
      failedUrl: "https://missing.example/",
      detail: "Host not found",
    });
    store.patchLocalTab(b.tabId, {
      navigationError: makeError(),
      history: makeHistory(),
      title: "Page 49",
      url: "https://b.example/page-49",
    });
    expect(onStructure).not.toHaveBeenCalled();
    expect(onB).toHaveBeenCalledTimes(2);
    expect(store.strip).toBe(initialStrip);

    const revAfterStructured = store.revision;
    store.patchLocalTab(b.tabId, {
      navigationError: makeError(),
      history: makeHistory(),
      title: "Page 49",
      url: "https://b.example/page-49",
    });
    expect(onB).toHaveBeenCalledTimes(2);
    expect(onAny).toHaveBeenCalledTimes(2);
    expect(store.revision).toBe(revAfterStructured);

    // No-op markLocalClosed for an unknown tab does not notify or bump revision.
    store.markLocalClosed(tab("unknown").tabId);
    expect(onStructure).not.toHaveBeenCalled();
    expect(store.revision).toBe(revAfterStructured);
  });
});

describe("a device's own copy of the tabs", () => {
  const profile = { profileId: createId("browserProfile"), name: "Personal" };
  const page = (tabId: string, extra: Partial<Tab> = {}) =>
    tab(tabId, `Title ${tabId}`, { profile, generation: 1, ...extra });
  const list = (revision: number, ...tabs: Tab[]) => ({
    tabs,
    layout: layout(revision, ...tabs.map(({ tabId }) => tabId)),
    complete: true,
  });
  /** As the file keeps it and the next launch reads it. */
  const relaunch = (saved: SavedTabs | null) => {
    const store = new TabStore();
    store.restore(SavedTabsSchema.parse(JSON.parse(JSON.stringify(saved))));
    return store;
  };
  const owed = (store: TabStore) =>
    [...store.outbox].map(([tabId, entry]) =>
      entry.kind === "closed" ? [entry.kind, tabId] : [entry.kind, tabId, outboxUrl(entry)],
    );
  /** Every order the strip is drawn in from now on, as it changes. */
  const orders = (store: TabStore) => {
    const seen: (readonly string[])[] = [];
    let last: readonly string[] = store.strip.ordered;
    store.subscribe(() => {
      const { ordered } = store.strip;
      if (ordered.join() !== last.join()) seen.push((last = ordered));
    });
    return seen;
  };

  it("shows the last known list, pins, groups and order at once, and as not confirmed", () => {
    const store = new TabStore();
    // There is nothing to start from before anything is known.
    expect(store.saved()).toBeNull();
    const group = {
      groupId: createId("tabGroup"),
      name: "Trip",
      color: "blue" as const,
      collapsed: false,
      tabIds: [page("b").tabId, page("c").tabId],
    };
    const mac = tab("window", "Notes", {
      kind: "window",
      appName: "Notes",
      bundleId: "com.apple.Notes",
      url: undefined,
      profile: undefined,
    });
    store.seed({
      tabs: [page("a"), page("b", { groupId: group.groupId }), page("c"), mac],
      layout: {
        revision: 9,
        items: [
          { kind: "tab", tabId: page("a").tabId, pinned: true },
          { kind: "group", group },
          { kind: "tab", tabId: mac.tabId },
        ],
      },
      complete: true,
    });
    const shown = relaunch(store.saved());
    expect(shown.strip).toEqual(store.strip);
    expect(shown.get("b")).toEqual(store.get("b"));
    expect(shown.get("window")).toEqual(mac);
    expect(shown.syncing).toBe(true);
    expect(shown.complete).toBe(false);
    // What was only shown again is nothing to tell the Host.
    expect(shown.outbox.size).toBe(0);
    expect(shown.saved()).toEqual(store.saved());
  });

  it("counts an empty list as one, and says when it is there", () => {
    const store = new TabStore();
    const heard = vi.fn();
    store.subscribe(heard);
    expect(store.listed).toBe(false);
    store.restore({ tabs: [], layout: layout(0), outbox: [] });
    expect(store.listed).toBe(true);
    expect(heard).toHaveBeenCalledOnce();
    store.clear();
    expect(store.listed).toBe(false);
  });

  it("keeps no Guest tab, no picture and nothing of what a page or computer was doing", () => {
    const store = new TabStore();
    const guests = [
      tab("guest", "Secret", { url: "https://secret.example/" }),
      tab("agents", "Secret", {
        url: "https://secret.example/agent",
        openedBy: { taskId: createId("thread") },
      }),
    ];
    const group = { groupId: createId("tabGroup"), name: "Secret plans", color: "red" as const };
    const busy = page("busy", {
      state: "unavailable",
      unavailableCode: "computer-offline",
      unavailableReason: "This computer is offline.",
      usedBy: [{ taskId: createId("thread") }],
      loading: true,
      pendingUrl: "https://busy.example/next",
      progress: 0.5,
      residency: "live",
      iconRef: "icon",
      preview: { ref: "picture", width: 10, height: 10 },
      navigationError: { kind: "offline", code: "-1009", failedUrl: "https://busy.example/" },
      history: { index: 0, entries: [{ index: 0, url: "https://busy.example/", title: "" }] },
    });
    store.seed({
      tabs: [busy, ...guests],
      layout: {
        revision: 2,
        items: [
          {
            kind: "group",
            group: { ...group, collapsed: false, tabIds: [guests[0]!.tabId] },
          },
          { kind: "tab", tabId: busy.tabId },
          { kind: "tab", tabId: guests[1]!.tabId },
          // Placed by the Host before its row arrived: it may be a Guest's.
          { kind: "tab", tabId: tab("unknown").tabId },
        ],
      },
      complete: true,
    });
    store.openHere(tab("local-guest", "Secret", { url: "https://secret.example/local" }));
    store.moveHere(guests[0]!.tabId, "https://secret.example/moved", "Secret", 1);
    store.closeHere(guests[1]!.tabId);
    // They wait for the Host as any other does, while the app runs.
    expect(owed(store)).toHaveLength(3);
    const saved = store.saved();
    expect(JSON.stringify(saved)).not.toMatch(/guest|agents|unknown|secret/iu);
    expect(saved).toEqual({
      tabs: [
        {
          tabId: "busy",
          kind: "page",
          title: "Title busy",
          url: "https://busy.example/",
          computer,
          profile,
          groupId: null,
          openedBy: "person",
          generation: 1,
          createdAt: at,
          updatedAt: at,
          state: "open",
          usedBy: [],
        },
      ],
      layout: layout(2, "busy"),
      outbox: [],
    });
  });

  it.each([
    ["a Guest's page", { profile: null }],
    ["a page with no address", { url: undefined }],
    ["an address no tab opens", { url: "file:///private/etc/passwd" }],
    ["a script for an address", { url: "javascript:alert(1)" }],
  ])("reads back no record with %s", (_, damage) => {
    const store = new TabStore();
    store.seed(list(1, page("a")));
    store.openHere(page("new"));
    store.moveHere(page("a").tabId, "https://a.example/next", "Next", 1);
    const saved = store.saved()!;
    expect(SavedTabsSchema.safeParse(saved).success).toBe(true);
    const [opened, moved] = saved.outbox as unknown as [{ tab: Tab }, object];
    const reads = (damaged: object) =>
      SavedTabsSchema.safeParse(JSON.parse(JSON.stringify({ ...saved, ...damaged }))).success;
    expect(reads({ tabs: [{ ...saved.tabs[0]!, ...damage }] })).toBe(false);
    expect(reads({ outbox: [{ ...opened, tab: { ...opened.tab, ...damage } }] })).toBe(false);
    if ("url" in damage) expect(reads({ outbox: [{ ...moved, ...damage }] })).toBe(false);
  });

  it("stays readable whatever a page here calls itself", () => {
    const store = new TabStore();
    store.seed(list(1, page("a"), page("b")));
    store.openHere({ ...page("long"), title: "x".repeat(5_000) });
    store.openHere({ ...page("endless"), url: `https://endless.example/${"x".repeat(20_000)}` });
    store.moveHere(page("a").tabId, "blob:https://a.example/1", "A file", 1);
    store.moveHere(page("b").tabId, "https://b.example/next", "x".repeat(5_000), 1);
    const told = vi.fn();
    store.subscribeOutbox(told);
    store.moveHere(page("b").tabId, "https://b.example/next", "x".repeat(5_000), 1);
    expect(told).not.toHaveBeenCalled();
    const shown = relaunch(store.saved());
    expect(shown.strip.ordered).toEqual(["a", "b", "long", "endless"]);
    expect(shown.get("a")?.url).toBe("https://a.example/");
    expect(shown.get("b")).toMatchObject({
      title: "x".repeat(1024),
      url: "https://b.example/next",
    });
    expect(shown.get("long")?.title).toHaveLength(1024);
    expect(shown.get("endless")?.url).toBe("about:blank");
  });

  it.each(["rows", "layout"] as const)(
    "gives way to the Host's own list, moving each tab at most once (%s first)",
    (first) => {
      const before = new TabStore();
      before.seed(list(4, page("a"), page("b"), page("c"), page("d")));
      const store = relaunch(before.saved());
      const seen = orders(store);
      // Meanwhile elsewhere: b closed, d moved first, e opened.
      const host = list(8, page("d"), page("a"), page("c"), page("e"));
      const land = {
        rows: () => store.replaceRows([page("a"), page("c"), page("d"), page("e")], true),
        layout: () => store.replaceLayout(host.layout),
      };
      land[first]();
      land[first === "rows" ? "layout" : "rows"]();
      expect(store.strip.ordered).toEqual(["d", "a", "c", "e"]);
      expect(store.syncing).toBe(false);
      expect(seen).toEqual([
        first === "rows" ? ["a", "c", "d"] : ["d", "a", "c"],
        ["d", "a", "c", "e"],
      ]);
      expect(store.outbox.size).toBe(0);
    },
  );

  it("holds what was done here through restarts, until the Host has it", async () => {
    let store = new TabStore();
    store.seed(list(4, page("a"), page("b"), page("c")));
    store.disconnected();
    store.closeHere(page("b").tabId);
    store.openHere(page("new"), page("a").tabId);
    // As a page that moves here is shown, then noted.
    store.patchLocalTab(page("c").tabId, { url: "https://c.example/further", title: "Further" });
    store.moveHere(page("c").tabId, "https://c.example/further", "Further", 1);
    const shown = () => ({
      order: store.strip.ordered,
      moved: store.get("c")?.url,
      owed: owed(store),
    });
    const kept = {
      order: ["a", "new", "c"],
      moved: "https://c.example/further",
      owed: [
        ["closed", "b"],
        ["opened", "new", "https://new.example/"],
        ["moved", "c", "https://c.example/further"],
      ],
    };
    expect(shown()).toEqual(kept);
    // Killed twice before any Host was reached.
    store = relaunch(relaunch(store.saved()).saved());
    expect(shown()).toEqual(kept);
    // The Host answers without having heard of any of it, then is told.
    const seen = orders(store);
    store.replaceRows([page("a"), page("b"), page("c")], true);
    store.replaceLayout(layout(4, "a", "b", "c"));
    expect(shown()).toEqual(kept);
    const further = { url: "https://c.example/further", title: "Further" };
    const client = createTabsClient({
      store,
      dispatch: async () => ({
        type: "tab.syncLocal",
        ...TabLocalSyncResultSchema.parse({
          tabs: [page("new"), page("c", { ...further, updatedAt: "2026-11-15T13:00:00.000Z" })],
          layout: layout(5, "a", "new", "c"),
          closeTabIds: [],
        }),
      }),
    });
    await client.syncLocalTabs({
      runnerId: createId("runner"),
      tabs: [
        { tabId: page("new").tabId, profileId: null, title: "", url: page("new").url! },
        { tabId: page("c").tabId, profileId: null, ...further },
      ],
      closedTabIds: [page("b").tabId],
    });
    expect(store.strip.ordered).toEqual(["a", "new", "c"]);
    expect(store.outbox.size).toBe(0);
    expect(seen).toEqual([]);
    expect(store.saved()).toMatchObject({ outbox: [], layout: { revision: 5 } });
  });

  it("keeps a new tab's place while its row is read before the layout that lists it", () => {
    const store = new TabStore();
    store.seed(list(1, page("a"), page("b")));
    store.openHere(page("new"), page("a").tabId);
    const seen = orders(store);
    store.replaceRows([page("a"), page("b"), page("new")], true);
    expect(store.strip.ordered).toEqual(["a", "new", "b"]);
    store.replaceLayout(layout(2, "a", "new", "b"));
    expect(store.strip.ordered).toEqual(["a", "new", "b"]);
    expect(seen).toEqual([]);
    expect(store.isLocalProvisional("new")).toBe(false);
  });

  // The cases a phone makes of these are in the phone's own `saved-tabs.test.tsx`.
  const here = "https://a.example/here";
  const sent = "https://a.example/sent";
  const newer = "https://a.example/newer";
  const was = page("a").url!;
  type Done = (store: TabStore) => void;
  const closes: Done = (store) => store.closeHere(page("a").tabId);
  const moves: Done = (store) => store.moveHere(page("a").tabId, here, "Here", 1);
  const movesAsSent: Done = (store) => {
    store.moveHere(page("a").tabId, sent, "Sent", 1);
    store.sendingLocal([{ tabId: page("a").tabId, url: sent }]);
    moves(store);
  };
  it.each<[string, Done, Tab[], unknown[]]>([
    ["a close of the tab as it is", closes, [page("a")], [["closed", "a"]]],
    ["no close of one reopened since", closes, [page("a", { generation: 3 })], []],
    ["no close of one whose pinned page ended", closes, [page("a", { generation: 2 })], []],
    ["no close of one that is gone", closes, [], []],
    ["a move from where it still is", moves, [page("a")], [["moved", "a", here]]],
    ["no move the Host has", moves, [page("a", { url: here })], []],
    ["no move of one gone further since", moves, [page("a", { url: newer })], []],
    ["no move of one reopened since", moves, [page("a", { generation: 3 })], []],
    ["no move of one that is gone", moves, [], []],
    ["a move past one sent", movesAsSent, [page("a", { url: sent })], [["moved", "a", here]]],
    ["a move past one that never came", movesAsSent, [page("a")], [["moved", "a", here]]],
    [
      "a move while an older may still come",
      movesAsSent,
      [page("a", { url: here })],
      [["moved", "a", here]],
    ],
    ["no move past a newer place", movesAsSent, [page("a", { url: newer })], []],
  ])("the Host's list leaves %s", (_, done, rows, left) => {
    const before = new TabStore();
    before.seed(list(4, page("a")));
    done(before);
    const store = relaunch(before.saved());
    // A part of the list is no word on what it lacks.
    store.seed({ ...list(5), complete: false });
    expect(store.outbox.size).toBe(1);
    store.replaceRows(rows, true);
    store.replaceLayout(layout(6, ...rows.map(({ tabId }) => tabId)));
    expect(owed(store)).toEqual(left);
    if (!left.length) expect([...store.rows.values()]).toEqual(rows);
  });

  it.each<[string, Done, Tab[], unknown[]]>([
    [
      "moved, from its first address",
      (store) => store.patchLocalTab(page("a").tabId, { url: here }),
      [page("a")],
      [["moved", "a", here]],
    ],
    [
      "moved, and gone further elsewhere",
      (store) => store.patchLocalTab(page("a").tabId, { url: here }),
      [page("a", { url: newer })],
      [],
    ],
    ["closed", closes, [page("a")], [["closed", "a"]]],
    ["closed, before the Host lists it", closes, [], [["closed", "a"]]],
    ["closed, and reopened elsewhere", closes, [page("a", { generation: 3 })], []],
  ])("a tab opened here whose answer was lost, then %s", (_, done, rows, left) => {
    const before = new TabStore();
    before.seed(list(4));
    before.openHere(page("a", { generation: undefined }));
    before.sendingLocal([{ tabId: page("a").tabId, url: was }]);
    done(before);
    const store = relaunch(before.saved());
    store.replaceRows(rows, true);
    store.replaceLayout(layout(6, ...rows.map(({ tabId }) => tabId)));
    expect(owed(store)).toEqual(left);
  });

  it("lets an entry go only once it is exactly what was sent", () => {
    const store = new TabStore();
    store.seed(list(4, page("a"), page("b")));
    const told = vi.fn();
    store.subscribeOutbox(told);
    const { tabId } = page("a");
    store.moveHere(tabId, sent, "Sent", 1);
    expect(told).toHaveBeenCalledOnce();
    // Said again, or shown elsewhere: nothing new to send.
    store.moveHere(tabId, sent, "Sent", 1);
    store.patchLocalTab(page("b").tabId, { loading: true });
    expect(told).toHaveBeenCalledOnce();
    store.sendingLocal([{ tabId, url: sent }]);
    store.moveHere(tabId, here, "Here", 1);
    const answer = (url: string, minute: number) =>
      store.applyLocalSync(
        {
          layout: layout(4, "a", "b"),
          tabs: [page("a", { url, updatedAt: `2026-11-15T13:0${minute}:00.000Z` })],
          closeTabIds: [],
        },
        [],
        [{ tabId, url }],
      );
    answer(sent, 1);
    expect(owed(store)).toEqual([["moved", "a", here]]);
    // However often it moves, all it is based on is what the Host last took.
    expect(store.outbox.get(tabId)).toMatchObject({ from: [sent] });
    expect(store.get("a")?.url).toBe(here);
    store.sendingLocal([{ tabId, url: here }]);
    answer(here, 2);
    expect(store.outbox.size).toBe(0);
    // Back before any of it was sent, there is nothing to say.
    store.moveHere(tabId, sent, "Sent", 1);
    store.moveHere(tabId, here, "Here", 1);
    expect(store.outbox.size).toBe(0);
  });

  it("never replaces a list the Host sent first, and still holds what was done here", () => {
    const before = new TabStore();
    before.seed(list(4, page("a"), page("gone"), page("b")));
    before.closeHere(page("b").tabId);
    before.openHere(page("new"));
    const store = new TabStore();
    store.replaceRows([page("a"), page("b"), page("c")], true);
    store.replaceLayout(layout(6, "c", "a", "b"));
    store.restore(before.saved()!);
    expect(store.strip.ordered).toEqual(["c", "a", "new"]);
    expect(store.complete).toBe(true);
    expect(owed(store)).toEqual([
      ["closed", "b"],
      ["opened", "new", "https://new.example/"],
    ]);
  });

  it("tells the Host of no close it asked for itself", () => {
    const store = new TabStore();
    store.seed(list(4, page("a"), page("b")));
    store.moveHere(page("a").tabId, here, "Here", 1);
    store.applyLocalSync(
      { layout: layout(4, "a", "b"), closeTabIds: [page("a").tabId] },
      [],
      [{ tabId: page("a").tabId, url: here }],
    );
    expect(store.strip.ordered).toEqual(["b"]);
    expect(store.outbox.size).toBe(0);
  });
});

function b_id() {
  return tab("b").tabId;
}
