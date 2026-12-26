import {
  DeviceIdSchema,
  TabSchema,
  createId,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import { TabLocalSyncResultSchema, type TabStream } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  SavedTabsSchema,
  settle,
  type DeviceTabs,
  type SavedTabs,
  type TabRecord,
} from "./device-tabs.js";
import { placeByKey, placeList, placeOf } from "./places.js";
import { TabStore } from "./tab-store.js";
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
/** A page opened here, as `openOnPhone` notes it. */
const opened = (tabs: DeviceTabs, tab: Tab, afterTabId?: TabId) =>
  tabs.note(tab, {
    url: tab.url,
    title: tab.title,
    generation: 1,
    afterTabId,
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

  it.each([
    { now: 1, what: "is as it was", closes: true },
    { now: 2, what: "let go of its page", closes: true },
    { now: 3, what: "was opened again elsewhere", closes: false },
  ])("closes a pinned tab at the Home when it $what since: $closes", async ({ now, closes }) => {
    const store = new TabStore();
    const pin = tab("pin", "Saved", { generation: 1 });
    store.seed({ tabs: [pin], layout: layout(1, "pin"), complete: true });
    store.markLocalClosed(pin.tabId);
    let listed = true;
    const client = createTabsClient({
      store,
      dispatch: async (command) => {
        if (command.type !== "tab.syncLocal") throw new Error(command.type);
        // As `TabStore.syncLocal` of every Home that knows generations.
        listed = now > command.closedTabs![0]!.generation;
        const shown = listed ? layout(1, "pin") : layout(2);
        return { type: "tab.syncLocal", tabs: [], layout: shown, closeTabIds: [] };
      },
    });
    await client.syncLocalTabs({
      runnerId: createId("runner"),
      tabs: [],
      closedTabs: [{ tabId: pin.tabId, generation: 1 }],
    });
    expect(listed).toBe(!closes);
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

  it("shows a tab opened again elsewhere, though this device's close or old page of it came first", () => {
    const store = new TabStore();
    const first = tab("first");
    const was = tab("again", "Before", { generation: 1 });
    const again = tab("again", "Again", { generation: 3 });
    const list = (revision: number, row: Tab) => ({
      tabs: [first, row],
      layout: layout(revision, "first", "again"),
      complete: true,
    });
    store.seed(list(5, was));
    store.markLocalClosed(was.tabId);
    // The list from before the close still has it.
    store.replaceCurrent(list(5, was));
    expect(store.strip.ordered).toEqual(["first"]);
    store.replaceCurrent(list(7, again));
    expect(store.get(again.tabId)?.title).toBe("Again");
    expect(store.pendingLocalCloseCount).toBe(0);
    // The Home refused the first generation. Its answer, or a replay of it, carries today's list.
    store.applyLocalSync(
      { layout: layout(7, "first", "again"), tabs: [], closeTabIds: [again.tabId] },
      [],
      new Map([[again.tabId, 1]]),
    );
    expect(store.strip.ordered).toEqual(["first", "again"]);
    expect(store.pendingLocalCloseCount).toBe(0);
  });

  it.each(["tab.registerLocal", "tab.syncLocal"] as const)(
    "shows a tab opened again elsewhere while %s of its old page was refused, without that page's title",
    async (type) => {
      const store = new TabStore();
      const was = tab("again", "Before");
      const again = tab("again", "Again", { generation: 3 });
      store.seed({ tabs: [was], layout: layout(5, "again"), complete: true });
      store.patchLocalTab(was.tabId, { title: "Old page" });
      const client = createTabsClient({
        store,
        dispatch: async () => {
          store.replaceCurrent({ tabs: [again], layout: layout(7, "again"), complete: true });
          return { type, layout: layout(7, "again"), tabs: [], closeTabIds: [was.tabId] };
        },
      });
      // The generation is the one held as it is sent, whether or not the page names it.
      const entry = { tabId: was.tabId, profileId: null, url: was.url!, title: was.title };
      const runnerId = createId("runner");
      if (type === "tab.registerLocal") await client.registerLocalTab({ runnerId, ...entry });
      else await client.syncLocalTabs({ runnerId, tabs: [entry] });
      expect(store.strip.ordered).toEqual(["again"]);
      expect(store.get(again.tabId)?.title).toBe("Again");
      expect(store.pendingLocalCloseCount).toBe(0);
    },
  );

  it("keeps a tab closed here again, though its first page is only now refused", () => {
    const store = new TabStore();
    const again = tab("again", "Again", { generation: 3 });
    store.seed({ tabs: [again], layout: layout(7, "again"), complete: true });
    store.markLocalClosed(again.tabId);
    store.applyLocalSync(
      { layout: layout(7, "again"), tabs: [], closeTabIds: [again.tabId] },
      [],
      new Map([[again.tabId, 1]]),
    );
    expect(store.strip.ordered).toEqual([]);
    expect(store.pendingLocalCloseCount).toBe(1);
  });

  it("keeps a pin closed here hidden, though the end of its page counts its generation up", () => {
    const store = new TabStore();
    const pin = tab("pin", "Pin", { generation: 1 });
    const listed = (generation: number) => ({
      tabs: [{ ...pin, generation }],
      layout: layout(5, "pin"),
      complete: true,
    });
    store.seed(listed(1));
    // Closing it ends its page first, which the Home can hear and tell of before the close.
    store.markLocalClosed(pin.tabId);
    store.replaceCurrent(listed(2));
    expect(store.strip.ordered).toEqual([]);
    expect(store.pendingLocalCloseCount).toBe(1);
  });

  it("keeps a closed reopened tab hidden against a stale list even before the Home listed it", () => {
    const store = new TabStore();
    const first = tab("first");
    const reopened = tab("reopened", "Third", { generation: 3 });
    const later = tab("reopened", "Fifth", { generation: 5 });
    store.seed({ tabs: [first], layout: layout(5, "first"), complete: false });
    store.upsertLocalTab(reopened);
    store.markLocalClosed(reopened.tabId);
    // A stale snapshot from before the close arrives with the same generation that was closed.
    store.replaceCurrent({
      tabs: [first, reopened],
      layout: layout(5, "first", "reopened"),
      complete: true,
    });
    expect(store.strip.ordered).toEqual(["first"]);
    // Only a later generation shows it again.
    store.replaceCurrent({
      tabs: [first, later],
      layout: layout(7, "first", "reopened"),
      complete: true,
    });
    expect(store.strip.ordered).toEqual(["first", "reopened"]);
    expect(store.get(later.tabId)?.title).toBe("Fifth");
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
  const makeStore = () => {
    const store = new TabStore();
    store.useDeviceTabs();
    return store;
  };
  /** As the file keeps it and the next launch reads it. */
  const relaunch = (saved: SavedTabs | null) => {
    const store = makeStore();
    store.restoreDeviceTabs(SavedTabsSchema.parse(JSON.parse(JSON.stringify(saved))));
    return store;
  };
  const owed = (store: TabStore) =>
    [...store.deviceTabs!.records].map(([tabId, rec]) =>
      rec.closed ? ["closed", tabId] : ["open", tabId, rec.tab.url],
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

  it("ends, keeps or gives way a tab of this phone by what the Home says of it", () => {
    const a = page("a");
    const record: TabRecord = { tab: { ...a, generation: 1 }, closed: false, at: 5 };
    const unheard: TabRecord = { tab: record.tab, closed: false };
    const closed: TabRecord = { closed: true, tab: { tabId: a.tabId, generation: 1 } };
    // Closed and opened again elsewhere since: it is where the Home has it, even if closed here.
    const again = page("a", { generation: 3, url: "https://a.example/reopened" });
    for (const each of [record, closed])
      expect(settle(each, again, layout(6, "a"), true)).toEqual({
        tab: again,
        closed: false,
        at: 6,
      });
    expect(settle(record, again, layout(6), false)).toBeUndefined();
    // Not in a list as new as one that had it: closed elsewhere.
    expect(settle(record, undefined, layout(5), false)).toBeUndefined();
    // Not in an older one, or in none yet: that says nothing.
    expect(settle(record, undefined, layout(4), false)).toBe(record);
    expect(settle(record, undefined, undefined, false)).toBe(record);
    // The Home may not have heard of it, and has once it lists it.
    expect(settle(unheard, undefined, layout(5), false)).toBe(unheard);
    expect(settle(unheard, a, layout(5, "a"), true)).toEqual(record);
    // The Home's count went back, after a restore: it is at the new count from then on.
    expect(settle(record, a, layout(2, "a"), true)).toEqual({ ...record, at: 2 });
    // A close stands until the Home has heard of it.
    expect(settle(closed, a, layout(9, "a"), true)).toBe(closed);
  });

  const away = {
    state: "unavailable",
    unavailableCode: "computer-offline",
    unavailableReason: "This computer is offline.",
  } as const;

  it("shows this phone's own tabs within reach while the Home cannot reach the phone", () => {
    const mac = { computerId: createId("device"), name: "Mac" };
    const store = makeStore();
    store.useDeviceTabs({ runnerId: computer.computerId });
    const guest = tab("guest", "Guest", { profile: null });
    const others = page("mac", { ...away, computer: mac });
    store.seed(list(1, page("own", away), { ...guest, ...away }, others));
    expect(store.get("own")).toEqual(page("own"));
    // Nothing is kept of a Guest tab whose page does not run, and it opens here all the same.
    expect(store.get("guest")).toEqual({ ...guest, generation: 1 });
    expect(store.get("mac")).toMatchObject(away);
    // Nor once the Home began another history, before its list is here again.
    store.clear(true);
    expect(store.get("own")).toEqual(page("own"));
  });

  it("shows its own tabs within reach as soon as it learns which device it is", () => {
    const store = makeStore();
    store.useDeviceTabs({ runnerId: createId("runner") });
    const deviceId = DeviceIdSchema.parse(createId("device"));
    const own = page("own", { computer: { computerId: deviceId, name: "Phone" } });
    store.seed(list(1, { ...own, ...away }));
    expect(store.get("own")?.state).toBe("unavailable");
    const heard = vi.fn();
    store.subscribeTab("own", heard);
    store.useDeviceTabs({ deviceId });
    expect(store.get("own")).toEqual(own);
    store.useDeviceTabs({ deviceId });
    expect(heard).toHaveBeenCalledOnce();
  });

  it("keeps a tab a command opened, or opened again, while a layout arrives before its row", () => {
    const web = new TabStore();
    web.seed(list(1, page("a")));
    web.applyCommand({ layout: layout(2, "a", "new"), tabs: [page("new")] });
    expect(web.replaceLayout(layout(2, "a", "new"))).toBe(true);
    expect(web.strip.ordered).toEqual(["a", "new"]);
    expect(web.get("new")).toBeDefined();
    web.markInventoryStale();
    web.applyCommand({
      layout: layout(3, "a", "new"),
      tabs: [page("a", { generation: 3, url: "https://a.example/gen3" })],
    });
    expect(web.replaceLayout(layout(3, "a", "new"))).toBe(true);
    expect(web.get("a")?.generation).toBe(3);
    expect(web.get("a")?.url).toBe("https://a.example/gen3");
  });

  it("shows the last known list, pins, groups and order at once, and as not confirmed", () => {
    const store = makeStore();
    // There is nothing to start from before anything is known.
    expect(store.deviceTabs!.saved()).toBeNull();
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
    const shown = relaunch(store.deviceTabs!.saved());
    expect(shown.strip).toEqual(store.strip);
    expect(shown.get("b")).toEqual(store.get("b"));
    expect(shown.get("window")).toEqual(mac);
    expect(shown.syncing).toBe(true);
    expect(shown.complete).toBe(false);
    // What was only shown again is nothing to tell the Host.
    expect(shown.deviceTabs!.records.size).toBe(0);
    expect(shown.deviceTabs!.saved()).toEqual(store.deviceTabs!.saved());
  });

  it("works out what is kept of a tab once, not again at every save", () => {
    const store = makeStore();
    const rows = Array.from({ length: 300 }, (_, at) => page(`tab-${at}`));
    store.seed(list(1, ...rows));
    const checked = vi.spyOn(TabSchema, "safeParse");
    try {
      const first = store.deviceTabs!.saved()!;
      expect(checked).toHaveBeenCalledTimes(300);
      expect(store.deviceTabs!.saved()).toEqual(first);
      expect(checked).toHaveBeenCalledTimes(300);
      store.replaceRows([page("tab-0", { title: "Renamed" }), ...rows.slice(1)], true);
      expect(store.deviceTabs!.saved()!.tabs[0]).toMatchObject({ title: "Renamed" });
      expect(checked).toHaveBeenCalledTimes(301);
    } finally {
      checked.mockRestore();
    }
  });

  it("counts an empty restored list as held, and clears it on clear()", () => {
    const store = makeStore();
    const heard = vi.fn();
    store.deviceTabs!.subscribe(heard);
    expect(store.deviceTabs!.hasList).toBe(false);
    store.restoreDeviceTabs({ tabs: [], layout: layout(0), records: [] });
    expect(store.deviceTabs!.hasList).toBe(true);
    expect(heard).toHaveBeenCalledOnce();
    store.clear();
    expect(store.deviceTabs!.hasList).toBe(false);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("keeps no Guest tab, no picture and nothing of what a page or computer was doing", () => {
    const store = makeStore();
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
        ],
      },
      complete: true,
    });
    store.updateDeviceTabs((d) => {
      opened(d, tab("local-guest", "Secret", { url: "https://secret.example/local" }));
      d.note(guests[0]!, { url: "https://secret.example/moved", title: "Secret", generation: 1 });
      d.close(guests[1]!);
    });
    // They wait for the Host as any other does, while the app runs.
    expect(owed(store)).toHaveLength(3);
    const saved = store.deviceTabs!.saved();
    expect(JSON.stringify(saved)).not.toMatch(/guest|unknown|secret/iu);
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
      // Only that one was closed, for the Home to hear.
      records: [{ closed: true, tab: { tabId: "agents", generation: 1 } }],
    });
  });

  it.each([
    ["a Guest's page", { profile: null }],
    ["a page with no address", { url: undefined }],
    ["an address no tab opens", { url: "file:///private/etc/passwd" }],
    ["a script for an address", { url: "javascript:alert(1)" }],
    ["a pending address", { pendingUrl: "file:///private" }],
    [
      "a failed address",
      { navigationError: { kind: "offline", code: "offline", failedUrl: "file:///private" } },
    ],
    [
      "history",
      { history: { index: 0, entries: [{ index: 0, url: "file:///private", title: "" }] } },
    ],
  ])("reads back no record with %s", (_, damage) => {
    const store = makeStore();
    store.seed(list(1, page("a")));
    store.updateDeviceTabs((d) => {
      opened(d, page("new"));
      d.note(page("a"), { url: "https://a.example/next", title: "Next", generation: 1 });
    });
    const saved = store.deviceTabs!.saved()!;
    expect(SavedTabsSchema.safeParse(saved).success).toBe(true);
    const [added, moved] = saved.records as unknown as [{ tab: Tab }, { tab: Tab }];
    const reads = (damaged: object) =>
      SavedTabsSchema.safeParse(JSON.parse(JSON.stringify({ ...saved, ...damaged }))).success;
    expect(reads({ tabs: [{ ...saved.tabs[0]!, ...damage }] })).toBe(false);
    expect(reads({ records: [{ ...added, tab: { ...added.tab, ...damage } }] })).toBe(false);
    expect(reads({ records: [{ ...moved, tab: { ...moved.tab, ...damage } }] })).toBe(false);
  });

  it("stays readable whatever a page here calls itself", () => {
    const store = makeStore();
    store.seed(list(1, page("a"), page("b")));
    store.updateDeviceTabs((d) => {
      opened(d, { ...page("long"), title: "x".repeat(5_000) });
      opened(d, {
        ...page("endless"),
        url: `https://endless.example/${"x".repeat(20_000)}`,
      });
      d.note(page("a"), { url: "blob:https://a.example/1", title: "A file", generation: 1 });
      d.note(page("b"), { url: "https://b.example/next", title: "x".repeat(5_000), generation: 1 });
    });
    const told = vi.fn();
    store.deviceTabs!.subscribe(told);
    store.updateDeviceTabs((d) =>
      d.note(page("b"), { url: "https://b.example/next", title: "x".repeat(5_000), generation: 1 }),
    );
    expect(told).not.toHaveBeenCalled();
    const shown = relaunch(store.deviceTabs!.saved());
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
      const before = makeStore();
      before.seed(list(4, page("a"), page("b"), page("c"), page("d")));
      const store = relaunch(before.deviceTabs!.saved());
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
      expect(seen).toEqual(
        first === "rows"
          ? [
              ["a", "c", "d"],
              ["d", "a", "c", "e"],
            ]
          : [
              ["d", "a", "c"],
              ["d", "a", "c", "e"],
            ],
      );
      expect(store.deviceTabs!.records.size).toBe(0);
    },
  );

  it("holds what was done here through restarts, and until the Host answered", () => {
    let store = makeStore();
    store.seed(list(4, page("a"), page("b"), page("c")));
    store.disconnected();
    store.updateDeviceTabs((d) => {
      d.close(page("b"));
      opened(d, page("new"), page("a").tabId);
      d.note(page("c"), { url: "https://c.example/further", title: "Further", generation: 1 });
    });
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
        ["open", "new", "https://new.example/"],
        ["open", "c", "https://c.example/further"],
      ],
    };
    expect(shown()).toEqual(kept);
    // Killed twice before any Host was reached.
    store = relaunch(relaunch(store.deviceTabs!.saved()).deviceTabs!.saved());
    expect(shown()).toEqual(kept);
    // The Host answers without having heard of any of it, then is told.
    const seen = orders(store);
    store.replaceRows([page("a"), page("b"), page("c")], true);
    store.replaceLayout(layout(4, "a", "b", "c"));
    expect(shown()).toEqual(kept);
    const further = { url: "https://c.example/further", title: "Further" };
    const answer = {
      tabs: [page("new"), page("c", { ...further, updatedAt: "2026-11-15T13:00:00.000Z" })],
      layout: layout(5, "a", "new", "c"),
      closeTabIds: [],
    };
    store.applyLocalSync(answer);
    store.updateDeviceTabs((d) =>
      d.answered(
        {
          tabs: [{ tabId: page("new").tabId }, { tabId: page("c").tabId }],
          closedTabs: [{ tabId: page("b").tabId, generation: 1 }],
        },
        answer,
      ),
    );
    expect(store.strip.ordered).toEqual(["a", "new", "c"]);
    // The close is over with. The others stay, and the Home has had them since.
    expect(store.deviceTabs!.records.has(page("b").tabId)).toBe(false);
    expect(store.deviceTabs!.records.get(page("new").tabId)).toMatchObject({ at: 5 });
    expect(store.deviceTabs!.records.get(page("c").tabId)).toMatchObject({ at: 5 });
    expect(seen).toEqual([]);
  });

  it("keeps a new tab's place while its row is read before the layout that lists it", () => {
    const store = makeStore();
    store.seed(list(1, page("a"), page("b")));
    store.updateDeviceTabs((d) => opened(d, page("new"), page("a").tabId));
    const seen = orders(store);
    store.replaceRows([page("a"), page("b"), page("new")], true);
    expect(store.strip.ordered).toEqual(["a", "new", "b"]);
    store.replaceLayout(layout(2, "a", "new", "b"));
    expect(store.strip.ordered).toEqual(["a", "new", "b"]);
    expect(seen).toEqual([]);
    expect(store.isLocalProvisional("new")).toBe(false);
  });

  it("keeps an opener only if saved and refuses non-page records", () => {
    const store = makeStore();
    const guest = tab("secret");
    store.seed(list(1, guest, { ...page("secret2"), profile: undefined }, page("a")));
    store.updateDeviceTabs((d) => {
      opened(d, page("b"), guest.tabId);
      opened(d, page("c"), page("b").tabId);
    });
    const saved = store.deviceTabs!.saved()!;
    expect(saved.records[0]).not.toHaveProperty("afterTabId");
    expect(JSON.stringify(saved)).not.toContain("secret");
    expect(saved.records[1]).toMatchObject({ afterTabId: "b" });
    const { url: _url, profile: _profile, ...nonPage } = page("bad");
    expect(
      SavedTabsSchema.safeParse({
        ...saved,
        records: [{ tab: { ...nonPage, kind: "phone" }, closed: false }],
      }).success,
    ).toBe(false);
  });

  const here = "https://a.example/here";
  it.each(["opened", "moved", "closed"] as const)(
    "replaces an old %s record on a newer generation from Home",
    (kind) => {
      const store = makeStore();
      const a = page("a");
      store.seed(list(1, a));
      store.updateDeviceTabs((d) => {
        if (kind === "opened") opened(d, a);
        else if (kind === "moved") d.note(a, { url: here, title: "Here", generation: 1 });
        else d.close(a);
      });
      const next = relaunch(store.deviceTabs!.saved());
      next.replaceCurrent(list(2, page("a", { url: "https://old.test/" })));
      expect(next.deviceTabs!.records.size).toBe(1);
      expect(next.get("a")?.url).toBe(
        kind === "closed" ? undefined : kind === "opened" ? a.url : here,
      );
      next.replaceCurrent(list(3, page("a", { generation: 3 })));
      expect(next.deviceTabs!.records.get(a.tabId)?.tab.generation).toBe(3);
      expect(next.deviceTabs!.records.get(a.tabId)?.closed).toBe(false);
      expect(next.get("a")?.generation).toBe(3);
      expect(next.get("a")?.url).toBe(a.url);
    },
  );

  it.each(["rows", "layout"] as const)(
    "keeps consistent Home list on disk while rows and layout disagree (%s first)",
    (first) => {
      const before = makeStore();
      const rows = Array.from({ length: 12 }, (_, i) => page("t" + i));
      before.seed(list(4, ...rows));
      const next = makeStore();
      const half = {
        rows: () => next.replaceRows([], true),
        layout: () => next.replaceLayout(layout(5)),
      };
      half[first]();
      next.restoreDeviceTabs(before.deviceTabs!.saved()!);
      // Home list on disk is only updated when rows and layout agree.
      expect(relaunch(next.deviceTabs!.saved()).strip.ordered).toEqual(before.strip.ordered);
      half[first === "rows" ? "layout" : "rows"]();
      expect(next.strip.ordered).toEqual([]);
      expect(relaunch(next.deviceTabs!.saved()).strip.ordered).toEqual([]);
    },
  );

  it("never replaces a list the Host sent first, and still holds what was done here", () => {
    const before = makeStore();
    before.seed(list(4, page("a"), page("gone"), page("b")));
    before.updateDeviceTabs((d) => {
      d.close(page("b"));
      opened(d, page("new"));
    });
    const store = makeStore();
    store.replaceRows([page("a"), page("b"), page("c")], true);
    store.replaceLayout(layout(6, "c", "a", "b"));
    store.restoreDeviceTabs(before.deviceTabs!.saved()!);
    expect(store.strip.ordered).toEqual(["c", "a", "new"]);
    expect(store.complete).toBe(true);
    expect(owed(store)).toEqual([
      ["closed", "b"],
      ["open", "new", "https://new.example/"],
    ]);
  });

  it("never takes in a tab again that was closed by command before the disk was read", () => {
    const before = makeStore();
    before.seed(list(4, page("a")));
    before.updateDeviceTabs((d) => opened(d, page("new")));
    const store = makeStore();
    store.updateDeviceTabs((d) => d.closedByHome([page("new").tabId], true));
    store.restoreDeviceTabs(before.deviceTabs!.saved()!);
    expect(store.strip.ordered).toEqual(["a"]);
  });

  it("keeps a close made here since, when a command's older answer names the same tab", () => {
    const again = page("a", { generation: 3, url: "https://a.example/again" });
    const store = makeStore();
    store.useDeviceTabs({ runnerId: computer.computerId });
    store.seed(list(4, page("a"), page("b")));
    // Closed by a command whose answer is slow, then opened again elsewhere.
    store.replaceCurrent(list(6, again, page("b")));
    const answer = { layout: layout(5, "b"), closed: [page("a").tabId] };
    const heard = vi.fn();
    store.deviceTabs!.subscribe(heard);
    store.applyCommand(answer);
    // Its page here goes on.
    expect(heard).not.toHaveBeenCalled();
    expect(store.strip.ordered).toEqual(["a", "b"]);
    store.updateDeviceTabs((d) => d.close(again));
    store.applyCommand(answer);
    expect(store.strip.ordered).toEqual(["b"]);
    expect(owed(store)).toContainEqual(["closed", "a"]);
  });

  it("ends a tab closed by command that no list has shown yet, however late the answer", () => {
    const store = makeStore();
    store.seed(list(4, page("a")));
    store.updateDeviceTabs((d) => opened(d, page("new")));
    store.replaceCurrent(list(6, page("a")));
    expect(store.strip.ordered).toEqual(["a", "new"]);
    store.applyCommand({ layout: layout(6, "a"), closed: [page("new").tabId] });
    expect(store.strip.ordered).toEqual(["a"]);
  });

  it("ends a tab that was closed elsewhere before the answer that took it in arrived", () => {
    const store = makeStore();
    store.seed(list(4, page("a")));
    store.updateDeviceTabs((d) => opened(d, page("new")));
    store.replaceCurrent(list(6, page("a")));
    expect(store.strip.ordered).toEqual(["a", "new"]);
    const told = { tabs: [{ tabId: page("new").tabId, generation: 1 }], closedTabs: [] };
    store.updateDeviceTabs((d) =>
      d.answered(told, { layout: layout(5, "a", "new"), closeTabIds: [] }),
    );
    expect(store.strip.ordered).toEqual(["a"]);
  });

  it("keeps a pin closed here closed when the Home let go of its page, until it is opened again", () => {
    const store = makeStore();
    store.seed(list(4, page("a")));
    store.updateDeviceTabs((d) => d.close(page("a")));
    const ended = vi.fn();
    store.deviceTabs!.subscribe(ended);
    store.replaceCurrent(list(4, page("a", { generation: 2 })));
    expect(store.strip.ordered).toEqual([]);
    // It is still to be told, as of the generation the tab has now, and nothing ended by itself.
    expect(store.deviceTabs!.saved()!.records).toEqual([
      { closed: true, tab: { tabId: "a", generation: 2 } },
    ]);
    expect(ended.mock.calls.flat(2)).toEqual([]);
    store.replaceCurrent(list(6, page("a", { generation: 4 })));
    expect(store.strip.ordered).toEqual(["a"]);
  });

  it("ends a tab the Home refuses, though it still lists it", () => {
    const store = makeStore();
    store.seed(list(4, page("a"), page("b")));
    store.updateDeviceTabs((d) => d.note(page("a"), { url: here, title: "Here", generation: 1 }));
    const told = { tabs: [{ tabId: page("a").tabId, generation: 1 }], closedTabs: [] };
    const answer = { layout: layout(5, "a", "b"), closeTabIds: [page("a").tabId] };
    store.applyLocalSync(answer, []);
    store.updateDeviceTabs((d) => d.answered(told, answer));
    expect(store.strip.ordered).toEqual(["b"]);
    expect(store.deviceTabs!.records.size).toBe(0);
  });

  it.each([
    ["closed", [], false],
    ["moved", ["a"], false],
    ["closed", [], true],
    ["moved", ["a"], true],
  ] as const)(
    "takes in a tab %s in an earlier run, though the Home's list came before the disk (list %o, another history %s)",
    (did, left, another) => {
      const before = makeStore();
      before.seed(list(4, page("a")));
      before.updateDeviceTabs((d) => {
        if (did === "closed") d.close(page("a"));
        else d.note(page("a"), { url: here, title: "Here", generation: 1 });
      });
      const store = makeStore();
      store.useDeviceTabs({ runnerId: computer.computerId });
      store.seed(list(4, page("a")));
      if (another) store.clear(true);
      store.restoreDeviceTabs(before.deviceTabs!.saved()!);
      expect(store.strip.ordered).toEqual(left);
      expect(store.get("a")?.url).toBe(did === "closed" ? undefined : here);
    },
  );
});

function b_id() {
  return tab("b").tabId;
}

it("hides an old site's icon during a local navigation, including while a delayed Home row arrives", () => {
  const store = new TabStore();
  const page = tab("hbt:cloud:one", "Maps", { url: "https://maps.test/", iconRef: "maps" });
  const next = "https://news.test/";
  const order = layout(1, page.tabId);
  store.seed({ tabs: [page], layout: order, complete: true });
  store.patchLocalTab(page.tabId, { url: next });
  expect(store.get(page.tabId)?.iconRef).toBeNull();
  store.applyLocalSync({ layout: order, tabs: [{ ...page, title: "Changed" }], closeTabIds: [] });
  expect(store.get(page.tabId)?.iconRef).toBeNull();
  store.applyLocalSync({
    layout: order,
    tabs: [{ ...page, url: next, iconRef: "news" }],
    closeTabIds: [],
  });
  expect(store.get(page.tabId)?.iconRef).toBe("news");
});
