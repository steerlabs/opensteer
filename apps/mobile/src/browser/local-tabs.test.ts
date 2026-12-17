import {
  createTabsClient,
  TabStore,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { createId, createLocalTabId, DeviceIdSchema, TabSchema, type TabId } from "@opensteer/core";
import { TabSyncLocalInputSchema } from "@opensteer/protocol/tabs";
import { afterEach, expect, it, vi } from "vitest";
import { setup } from "../phone-browser/manager.test-support.js";
import {
  bindLocalTabs,
  closeOnPhone,
  deviceOwnsTab,
  localTabStarting,
  openOnPhone,
} from "./local-tabs.js";

afterEach(() => vi.useRealTimers());

async function fixture(online = false) {
  const f = await setup();
  await f.disconnect();
  const tabs = new TabStore();
  const layout = { revision: 1, items: [] };
  tabs.seed({ tabs: [], layout, complete: true });
  const snapshot = {
    deploymentId: f.deploymentId,
    user: { id: "reader" },
    session: "authenticated",
    connection: online ? "connected" : "connecting",
    machines: [],
    browserProfiles: [{ id: f.binding.profileId, name: "Saved", homeRunnerId: f.fence.runnerId }],
    tabs,
  } as unknown as HostSnapshot;
  const sync = vi.fn<HostClient["syncLocalTabs"]>(async () => ({
    tabs: [],
    layout,
    closeTabIds: [],
  }));
  const subscribers = new Set<() => void>();
  const host = {
    ...createTabsClient({
      store: tabs,
      dispatch: async (command) => {
        if (command.type !== "tab.syncLocal") throw new Error("Unexpected command");
        const { type, idempotencyKey: _key, ...input } = command;
        return { type, ...(await sync(input)) };
      },
    }),
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
  } as unknown as HostClient;
  const connect = (connected: boolean) => {
    snapshot.connection = connected ? "connected" : "connecting";
    for (const listener of subscribers) listener();
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const detach = bindLocalTabs(host, f.deploymentId, f.manager);
  const guest = {
    kind: "page" as const,
    computerId: DeviceIdSchema.parse(f.manager.runnerId),
    guest: true as const,
    url: "https://example.test/",
  };
  return { ...f, sync, tabs, connect, host, guest, detach, layout };
}

it("projects a phone profile synchronously while remote profiles and Home Guest links stay remote", async () => {
  const f = await fixture();
  try {
    const profileId = f.binding.profileId;
    const target = { kind: "page" as const, profileId, url: "https://saved.example/" };
    expect(openOnPhone(f.host, { ...target, profileId: createId("browserProfile") })).toBeNull();
    expect(openOnPhone(f.host, { kind: "page", guest: true, url: target.url })).toBeNull();
    expect(
      openOnPhone(f.host, { ...f.guest, computerId: DeviceIdSchema.parse(createId("runner")) }),
    ).toBeNull();
    const local = openOnPhone(f.host, target)!;
    expect(localTabStarting(f.host, local.tabId)).toBe(true);
    expect(TabSchema.parse(f.tabs.get(local.tabId))).toMatchObject({
      residency: "starting",
      url: target.url,
      profile: { profileId, name: "Saved" },
    });
    expect(f.manager.getTabPresentation(local.tabId)).toBeNull();
    await local.opened;
    expect(localTabStarting(f.host, local.tabId)).toBe(false);
    expect(f.manager.getTabPresentation(local.tabId)).toMatchObject({ profileId, isGuest: false });
    const second = openOnPhone(f.host, f.guest, { openerTabId: local.tabId })!;
    expect(f.tabs.strip.ordered).toEqual([local.tabId, second.tabId]);
    await second.opened;
    expect(f.sync).not.toHaveBeenCalled();
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync).toHaveBeenCalledOnce();
    const sent = TabSyncLocalInputSchema.parse(f.sync.mock.calls[0]![0]);
    expect(sent.runnerId).toBe(f.manager.runnerId);
    expect(sent.tabs.map(({ tabId }) => tabId)).toEqual([local.tabId, second.tabId]);
    expect(sent.tabs[1]).toMatchObject({ openerTabId: local.tabId, profileId: null });
  } finally {
    f.detach();
  }
});

it("coalesces commits and titles, keeps progress local, and reconciles a Host closure after reconnect", async () => {
  const f = await fixture(true);
  try {
    const { tabId, opened } = openOnPhone(f.host, f.guest)!;
    await opened;
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync).toHaveBeenCalledOnce();
    const tab = f.native.tabs.get(tabId)!;
    const change = async (patch: Partial<typeof tab.metadata>) => {
      tab.metadata = { ...tab.metadata, revision: tab.metadata.revision + 1, ...patch };
      await f.native.emit({
        type: "tabChanged",
        epoch: f.native.epoch,
        sessionId: tab.sessionId,
        tabId,
        generation: tab.metadata.generation,
        metadata: tab.metadata,
      });
    };
    const tabBeforeProgress = f.tabs.get(tabId);
    const tabListener = vi.fn();
    const storeListener = vi.fn();
    const stopTab = f.tabs.subscribeTab(tabId, tabListener);
    const stopStore = f.tabs.subscribe(storeListener);
    for (const progress of [0.1, 0.3, 0.8]) {
      await change({ progress });
      expect(f.manager.getTabPresentation(tabId)?.progress).toBe(progress);
      expect(f.tabs.get(tabId)).toBe(tabBeforeProgress);
      await vi.advanceTimersByTimeAsync(100);
    }
    stopTab();
    stopStore();
    expect(tabListener).not.toHaveBeenCalled();
    expect(storeListener).not.toHaveBeenCalled();
    expect(f.sync).toHaveBeenCalledOnce();
    await change({ pendingUrl: null, url: "https://other.test/", progress: null, loading: false });
    await change({ title: "Other" });
    await change({ title: "Latest" });
    expect(f.tabs.get(tabId)).toMatchObject({ url: "https://other.test/", title: "Latest" });
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync).toHaveBeenCalledTimes(2);
    expect(f.sync.mock.calls.at(-1)![0].tabs[0]?.title).toBe("Latest");
    f.connect(false);
    const apply = vi.spyOn(f.manager, "applyHostClosedTabs");
    f.sync.mockResolvedValueOnce({ tabs: [], layout: f.layout, closeTabIds: [tabId] });
    f.connect(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(apply).toHaveBeenCalledExactlyOnceWith([tabId]);
    expect(f.tabs.pendingLocalCloseCount).toBe(0);
    expect(f.manager.getTabPresentation(tabId)).toBeNull();
    expect(f.tabs.get(tabId)).toBeUndefined();
    expect(f.sync.mock.calls.at(-1)![0]).toMatchObject({ tabs: [], ackedClosedTabIds: [tabId] });
  } finally {
    f.detach();
  }
});

it("destroys an idle Guest on a live Host removal without waiting for navigation or reconnect", async () => {
  const f = await fixture(true);
  try {
    const { tabId, opened } = openOnPhone(f.host, f.guest)!;
    await opened;
    await vi.advanceTimersByTimeAsync(100);
    f.tabs.replaceCurrent({
      tabs: [f.tabs.get(tabId)!],
      layout: { revision: 2, items: [{ kind: "tab", tabId }] },
      complete: true,
    });
    expect(f.native.tabs.has(tabId)).toBe(true);
    f.tabs.replaceCurrent({ tabs: [], layout: { revision: 3, items: [] }, complete: true });
    expect(f.manager.getTabPresentation(tabId)).toBeNull();
    await vi.advanceTimersByTimeAsync(100);
    expect(f.native.tabs.has(tabId)).toBe(false);
    expect(f.manager.getLocalSyncSnapshot().tabs).toEqual([]);
    expect(f.native.calls.some(({ method }) => method === "finishSessionFiles")).toBe(true);
    expect(f.sync).toHaveBeenCalledOnce();
  } finally {
    f.detach();
  }
});

it("wipes Guest immediately and serializes closes made during a failed or in-flight sync", async () => {
  const f = await fixture();
  try {
    const first = openOnPhone(f.host, f.guest)!;
    const second = openOnPhone(f.host, f.guest)!;
    await Promise.all([first.opened, second.opened]);
    const firstContext = f.manager.getLocalSyncSnapshot().tabs[0]!.guestContextId;
    const closing = closeOnPhone(f.host, first.tabId)!;
    expect(f.tabs.get(first.tabId)).toBeUndefined();
    expect(f.manager.getTabPresentation(first.tabId)).toBeNull();
    await closing;
    expect(f.sync).not.toHaveBeenCalled();
    const ack = vi.spyOn(f.manager, "acknowledgeLocalClosures");
    const inFlight = Promise.withResolvers<Awaited<ReturnType<HostClient["syncLocalTabs"]>>>();
    f.sync.mockRejectedValueOnce(new Error("link lost")).mockReturnValueOnce(inFlight.promise);
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(ack).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.sync).toHaveBeenCalledTimes(2);
    await closeOnPhone(f.host, second.tabId);
    expect(f.native.tabs.has(second.tabId)).toBe(false);
    expect(f.native.calls.some(({ method }) => method === "finishSessionFiles")).toBe(true);
    const next = openOnPhone(f.host, f.guest)!;
    await next.opened;
    expect(f.manager.getLocalSyncSnapshot().tabs[0]!.guestContextId).not.toBe(firstContext);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.sync).toHaveBeenCalledTimes(2);
    inFlight.resolve({ tabs: [], layout: f.layout, closeTabIds: [] });
    await vi.advanceTimersByTimeAsync(100);
    expect(ack.mock.calls).toEqual([[[first.tabId]], [[second.tabId]]]);
    expect(f.manager.getLocalSyncSnapshot().closedTabIds).toEqual([]);
    expect(f.tabs.pendingLocalCloseCount).toBe(0);
    expect(f.sync.mock.calls[2]![0].closedTabIds).toEqual([second.tabId]);
  } finally {
    f.detach();
  }
});

it("cancels an immediate provisional close and cleans up a refused native allocation", async () => {
  const f = await fixture();
  try {
    const first = openOnPhone(f.host, f.guest)!;
    await closeOnPhone(f.host, first.tabId);
    await first.opened;
    expect(f.tabs.get(first.tabId)).toBeUndefined();
    expect(f.manager.getTabPresentation(first.tabId)).toBeNull();
    vi.spyOn(f.native, "createLocalTab").mockRejectedValueOnce(new Error("allocation refused"));
    const failed = openOnPhone(f.host, f.guest)!;
    await expect(failed.opened).rejects.toThrow("allocation refused");
    expect(f.tabs.get(failed.tabId)).toBeUndefined();
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync).not.toHaveBeenCalled();
    expect(f.tabs.pendingLocalCloseCount).toBe(0);
    expect(closeOnPhone(f.host, "remote" as TabId)).toBeNull();
  } finally {
    f.detach();
  }
});

it("deduplicates identical connected local sync snapshots and cancels timers on detach", async () => {
  const f = await fixture(true);
  try {
    const { tabId, opened } = openOnPhone(f.host, f.guest)!;
    await opened;
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync).toHaveBeenCalledOnce();
    const tab = f.native.tabs.get(tabId)!;
    // Emitting a navigationCommitted with the exact same URL/title/residency pokes onLocalSyncNeeded
    // but must not spam Host with a redundant identical tab.syncLocal RPC while still connected.
    tab.metadata = { ...tab.metadata, revision: tab.metadata.revision + 1 };
    await f.native.emit({
      type: "navigationCommitted",
      epoch: f.native.epoch,
      sessionId: tab.sessionId,
      tabId,
      generation: tab.metadata.generation,
      navigationId: "nav-same",
      metadata: tab.metadata,
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(f.sync).toHaveBeenCalledOnce();
    // A real change queues a debounced sync, and detaching before it fires cancels the timer cleanly.
    tab.metadata = { ...tab.metadata, revision: tab.metadata.revision + 1, title: "Updated" };
    await f.native.emit({
      type: "tabChanged",
      epoch: f.native.epoch,
      sessionId: tab.sessionId,
      tabId,
      generation: tab.metadata.generation,
      metadata: tab.metadata,
    });
    f.detach();
    await vi.advanceTimersByTimeAsync(500);
    expect(f.sync).toHaveBeenCalledOnce();
  } finally {
    f.detach();
  }
});

it.each([
  [20, false],
  [20, true],
  [520, true],
] as const)(
  "syncs 550 local tabs and %i closes with a second-batch retry of %s",
  async (count, retry) => {
    const f = await fixture();
    try {
      const tabs = Array.from({ length: 550 }, () => ({
        tabId: createLocalTabId(),
        profileId: null,
        title: "Page",
        url: f.guest.url,
        residency: "discarded" as const,
      }));
      const closes = Array.from({ length: count }, () => createLocalTabId());
      const pending = new Set(closes);
      vi.spyOn(f.manager, "getLocalSyncSnapshot").mockImplementation(() => ({
        tabs,
        closedTabIds: [...pending],
      }));
      const ack = vi.spyOn(f.manager, "acknowledgeLocalClosures").mockImplementation((ids) => {
        for (const id of ids) pending.delete(id);
      });
      const first = Promise.withResolvers<Awaited<ReturnType<HostClient["syncLocalTabs"]>>>();
      f.sync.mockReturnValueOnce(first.promise);
      if (retry) f.sync.mockRejectedValueOnce(new Error("temporary failure"));
      f.connect(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(ack).not.toHaveBeenCalled();
      expect(f.sync).toHaveBeenCalledOnce();
      first.resolve({ tabs: [], layout: f.layout, closeTabIds: [] });
      await vi.advanceTimersByTimeAsync(100);
      expect(ack).toHaveBeenCalledExactlyOnceWith(closes.slice(0, 500));
      expect([...pending]).toEqual(closes.slice(500));
      expect(f.sync).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1100);
      const requests = f.sync.mock.calls.map(([input]) => TabSyncLocalInputSchema.parse(input));
      expect(requests.map((batch) => batch.tabs.length)).toEqual(retry ? [500, 50, 50] : [500, 50]);
      expect(requests[0]!.closedTabIds).toEqual(closes.slice(0, 500));
      expect(requests[1]!.closedTabIds).toEqual(closes.slice(500));
      if (retry) expect(requests[2]).toEqual(requests[1]);
      expect([...requests[0]!.tabs, ...requests.at(-1)!.tabs]).toEqual(tabs);
      expect([...pending]).toEqual([]);
      expect(ack.mock.calls.flatMap(([ids]) => ids)).toEqual(closes);
    } finally {
      f.detach();
    }
  },
);

it.each([
  ["keeps a pinned tab", true],
  ["closes any other tab", false],
])("%s when its page closes itself", async (_name, pinned) => {
  const f = await fixture(true);
  try {
    const target = { kind: "page" as const, profileId: f.binding.profileId, url: f.guest.url };
    const { tabId, opened } = openOnPhone(f.host, target)!;
    await opened;
    await vi.advanceTimersByTimeAsync(100);
    f.tabs.replaceCurrent({
      tabs: [f.tabs.get(tabId)!],
      layout: { revision: 2, items: [{ kind: "tab", tabId, ...(pinned && { pinned: true }) }] },
      complete: true,
    });
    f.sync.mockClear();
    const { metadata, sessionId } = f.native.tabs.get(tabId)!;
    f.native.tabs.delete(tabId);
    await f.native.emit({
      type: "closed",
      epoch: f.native.epoch,
      sessionId,
      tabId,
      generation: metadata.generation,
    });
    await vi.advanceTimersByTimeAsync(200);
    // The phone lets go of the page either way: a pin opens again as any tab of the Home's does.
    expect(f.manager.getTabPresentation(tabId)).toBeNull();
    expect(deviceOwnsTab(f.host, tabId)).toBe(false);
    expect(f.tabs.strip.pinned).toEqual(pinned ? [tabId] : []);
    expect(f.tabs.get(tabId) !== undefined).toBe(pinned);
    expect(f.sync.mock.calls.flatMap(([input]) => input.closedTabIds ?? [])).toEqual(
      pinned ? [] : [tabId],
    );
    // Nothing of a page goes with a kept tab, so the Home has it asleep.
    expect(f.sync.mock.calls.flatMap(([input]) => input.tabs)).toEqual(
      pinned
        ? [{ tabId, profileId: f.binding.profileId, title: expect.any(String), url: f.guest.url }]
        : [],
    );
  } finally {
    f.detach();
  }
});
