import { TabSchema, createId, type Tab, type TabLayout } from "@opensteer/core";
import type { TabStream } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { tabViewerStands } from "./browser-sleep.js";
import { TabStore } from "./tab-store.js";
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
  });

  it("keeps locally-owned tabs standing across Host syncs and reconnects via tabViewerStands", () => {
    expect(tabViewerStands(null, "asleep", { local: true, residency: "live" })).toBe(true);
    expect(tabViewerStands(null, undefined, { local: true, residency: "starting" })).toBe(true);
    expect(tabViewerStands(null, "open", { local: true, residency: "retained" })).toBe(true);
    expect(tabViewerStands(null, "open", { local: true })).toBe(true);
    expect(tabViewerStands(null, "asleep", { local: true, residency: "sleeping" })).toBe(false);
    expect(tabViewerStands(null, "open", { local: true, residency: "discarded" })).toBe(false);
    expect(tabViewerStands(null, "open", { local: true, residency: "crashed" })).toBe(false);
    expect(tabViewerStands(null, "unavailable", { local: true, residency: "live" })).toBe(false);
    // Remote viewer behavior stays unchanged.
    expect(tabViewerStands(null, "open")).toBe(false);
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

function b_id() {
  return tab("b").tabId;
}
