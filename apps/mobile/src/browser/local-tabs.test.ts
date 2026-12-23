import { HttpHostClient, SavedTabsSchema, type HostClient } from "@opensteer/client/host";
import { MockHostClient, MockPersonalHost } from "@opensteer/client/mock";
import {
  createId,
  createLocalTabId,
  DeviceIdSchema,
  RunnerIdSchema,
  TabSchema,
  type Tab,
  type TabId,
  type TabLayout,
} from "@opensteer/core";
import { TabSyncLocalInputSchema } from "@opensteer/protocol/tabs";
import { afterEach, expect, it, vi } from "vitest";
import { localTabsFixture as fixture, opened } from "./local-tabs.test-support.js";
import {
  bindLocalTabs,
  closeOnPhone,
  deviceOwnsTab,
  localBrowserProfileIds,
  localTabStarting,
  onLocalCloseSynced,
  openOnPhone,
  reopenOnPhone,
} from "./local-tabs.js";
import type { PhoneBrowserManager } from "../phone-browser/manager.js";
import { PhoneBrowserError } from "../phone-browser/native-port.js";
import { ModelBrowser } from "./saved-tabs.model.test-support.js";

afterEach(() => vi.useRealTimers());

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
    f.sync.mockResolvedValueOnce({
      tabs: [],
      layout: { revision: f.tabs.layout.revision + 1, items: [] },
      closeTabIds: [tabId],
    });
    f.connect(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(apply).toHaveBeenCalledExactlyOnceWith([tabId]);
    expect(f.tabs.deviceTabs!.records.size).toBe(0);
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
    expect(f.manager.describeLocalTabs()).toEqual([]);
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
    const firstContext = f.manager.describeLocalTabs()[0]!.guestContextId;
    const closing = closeOnPhone(f.host, first.tabId)!;
    expect(f.tabs.get(first.tabId)).toBeUndefined();
    expect(f.manager.getTabPresentation(first.tabId)).toBeNull();
    await closing;
    expect(f.sync).not.toHaveBeenCalled();
    const closes = () =>
      [...f.tabs.deviceTabs!.records].flatMap(([tabId, { closed }]) => (closed ? [tabId] : []));
    const inFlight = Promise.withResolvers<Awaited<ReturnType<HostClient["syncLocalTabs"]>>>();
    f.sync.mockRejectedValueOnce(new Error("link lost")).mockReturnValueOnce(inFlight.promise);
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(closes()).toEqual([first.tabId]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.sync).toHaveBeenCalledTimes(2);
    await closeOnPhone(f.host, second.tabId);
    expect(f.native.tabs.has(second.tabId)).toBe(false);
    expect(f.native.calls.some(({ method }) => method === "finishSessionFiles")).toBe(true);
    const next = openOnPhone(f.host, f.guest)!;
    await next.opened;
    expect(f.manager.describeLocalTabs()[0]!.guestContextId).not.toBe(firstContext);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.sync).toHaveBeenCalledTimes(2);
    inFlight.resolve({ tabs: [], layout: f.layout, closeTabIds: [] });
    await vi.advanceTimersByTimeAsync(100);
    expect(closes()).toEqual([]);
    expect(f.sync.mock.calls.map(([input]) => input.closedTabIds)).toEqual([
      [first.tabId],
      [first.tabId],
      [second.tabId],
    ]);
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
    // Neither was ever a tab the Home should list.
    expect(f.sync.mock.calls.flatMap(([input]) => input.tabs)).toEqual([]);
    expect(f.tabs.deviceTabs!.records.size).toBe(0);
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
        generation: 1,
        residency: "discarded" as const,
      }));
      const closes = Array.from({ length: count }, () => createLocalTabId());
      vi.spyOn(f.manager, "describeLocalTabs").mockReturnValue(tabs);
      const now = new Date().toISOString();
      const makeRow = (tabId: TabId, title: string) =>
        TabSchema.parse({
          tabId,
          kind: "page",
          computer: { computerId: f.guest.computerId, name: "Phone" },
          title,
          url: f.guest.url,
          profile: null,
          groupId: null,
          openedBy: "person",
          state: "open",
          usedBy: [],
          createdAt: now,
          updatedAt: now,
        });
      f.tabs.seed({
        tabs: closes.map((tabId) => makeRow(tabId, "Test")),
        layout: { revision: 1, items: closes.map((tabId) => ({ kind: "tab", tabId })) },
        complete: true,
      });
      for (const tab of tabs)
        f.tabs.updateDeviceTabs((d) => opened(d, makeRow(tab.tabId, tab.title)));
      for (const tabId of closes) f.tabs.updateDeviceTabs((d) => d.close(f.tabs.get(tabId)!));
      const pendingCloses = () =>
        [...f.tabs.deviceTabs!.records].flatMap(([tabId, { closed }]) => (closed ? [tabId] : []));
      const first = Promise.withResolvers<Awaited<ReturnType<HostClient["syncLocalTabs"]>>>();
      f.sync.mockReturnValueOnce(first.promise);
      if (retry) f.sync.mockRejectedValueOnce(new Error("temporary failure"));
      f.connect(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(pendingCloses()).toHaveLength(count);
      expect(f.sync).toHaveBeenCalledOnce();
      first.resolve({
        tabs: [],
        layout: {
          revision: 2,
          items: [
            ...closes.slice(500).map((tabId) => ({ kind: "tab" as const, tabId })),
            ...tabs.slice(0, 500).map(({ tabId }) => ({ kind: "tab" as const, tabId })),
          ],
        },
        closeTabIds: [],
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(f.sync.mock.calls[0]![0].closedTabIds).toEqual(closes.slice(0, 500));
      if (retry) expect(pendingCloses()).toEqual(closes.slice(500));
      expect(f.sync).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1100);
      const requests = f.sync.mock.calls.map(([input]) => TabSyncLocalInputSchema.parse(input));
      expect(requests.map((batch) => batch.tabs.length)).toEqual(retry ? [500, 50, 50] : [500, 50]);
      expect(requests[0]!.closedTabIds).toEqual(closes.slice(0, 500));
      expect(requests[1]!.closedTabIds).toEqual(closes.slice(500));
      if (retry) expect(requests[2]).toEqual(requests[1]);
      expect([...requests[0]!.tabs, ...requests.at(-1)!.tabs]).toEqual(tabs);
      expect(pendingCloses()).toEqual([]);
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
    const kept: TabLayout = {
      revision: 2,
      items: [{ kind: "tab", tabId, ...(pinned && { pinned: true }) }],
    };
    f.tabs.replaceCurrent({ tabs: [f.tabs.get(tabId)!], layout: kept, complete: true });
    f.sync.mockClear();
    f.sync.mockResolvedValue({
      tabs: [],
      layout: pinned ? kept : { revision: 3, items: [] },
      closeTabIds: [],
    });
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
        ? [
            {
              tabId,
              generation: 1,
              profileId: f.binding.profileId,
              title: expect.any(String),
              url: f.guest.url,
            },
          ]
        : [],
    );
  } finally {
    f.detach();
  }
});

it("routes a newly created unprovisioned phone profile through Host until attached, then opens locally and stops again on delete", async () => {
  const f = await fixture(true);
  try {
    const freshProfileId = createId("browserProfile");
    const snapshot = f.host.getSnapshot();
    snapshot.browserProfiles.push({
      id: freshProfileId,
      name: "Tim's iPhone",
      homeRunnerId: f.manager.runnerId,
    });
    const target = { kind: "page" as const, profileId: freshProfileId, url: "https://google.com/" };

    // Before first Host attach: native store does not hold this profile yet.
    expect(localBrowserProfileIds(f.host).has(freshProfileId)).toBe(false);
    expect(openOnPhone(f.host, target)).toBeNull();

    // Host binds the profile and sends browser.attach -> native store is provisioned and ready.
    const freshBinding = {
      ...f.binding,
      profileId: freshProfileId,
      bindingId: crypto.randomUUID(),
    };
    const onChanged = vi.fn();
    const stop = f.manager.onLocalProfilesChanged(onChanged);
    await f.relayConnect();
    await f.attach({
      sessionId: `bsn_${crypto.randomUUID()}`,
      initialSurfaceId: createLocalTabId(),
      identity: {
        kind: "profile-local",
        binding: freshBinding,
        initialized: false,
        readyUrl: "https://host.test/ready",
      },
    });
    expect(onChanged).toHaveBeenCalled();
    expect(localBrowserProfileIds(f.host).has(freshProfileId)).toBe(true);

    // Tab #2 opens synchronously on-device!
    const local = openOnPhone(f.host, target)!;
    expect(local).not.toBeNull();
    await local.opened;
    expect(f.manager.getTabPresentation(local.tabId)).toMatchObject({
      profileId: freshProfileId,
      isGuest: false,
    });

    // Deleting the profile immediately revokes local readiness.
    const changesBeforeDelete = onChanged.mock.calls.length;
    const { channelId: _channelId, ...deleteEnvelope } = f.currentEnvelope();
    await f.relay({
      ...deleteEnvelope,
      type: "browser.profile.delete",
      requestId: crypto.randomUUID(),
      binding: freshBinding,
      deletionId: crypto.randomUUID(),
    });
    expect(onChanged.mock.calls.length).toBeGreaterThan(changesBeforeDelete);
    expect(localBrowserProfileIds(f.host).has(freshProfileId)).toBe(false);
    expect(openOnPhone(f.host, target)).toBeNull();
    stop();
  } finally {
    f.detach();
  }
});

it("does not advertise readiness when initial attach tab creation fails, and restores readiness on navigationCommitted after an early inventory refresh", async () => {
  const f = await fixture(true);
  try {
    const failedProfileId = createId("browserProfile");
    const failedBinding = {
      ...f.binding,
      profileId: failedProfileId,
      bindingId: crypto.randomUUID(),
    };
    const snapshot = f.host.getSnapshot();
    snapshot.browserProfiles.push({
      id: failedProfileId,
      name: "Failed Attach",
      homeRunnerId: f.manager.runnerId,
    });

    // 1. Failed tab creation during initial attach must NOT mark the profile ready.
    await f.relayConnect();
    const createTabSpy = vi
      .spyOn(f.native, "createTab")
      .mockRejectedValueOnce(new Error("native tab create failed"));
    await f.attach({
      sessionId: `bsn_${crypto.randomUUID()}`,
      initialSurfaceId: createLocalTabId(),
      identity: {
        kind: "profile-local",
        binding: failedBinding,
        initialized: false,
        readyUrl: "https://host.test/ready",
      },
    });
    createTabSpy.mockRestore();
    expect(localBrowserProfileIds(f.host).has(failedProfileId)).toBe(false);
    expect(
      openOnPhone(f.host, {
        kind: "page",
        profileId: failedProfileId,
        url: "https://example.com/",
      }),
    ).toBeNull();

    // 2. Reconnect before first commit omits uninitialized profile in native inventory;
    //    subsequent navigationCommitted restores readiness so offline local opens work.
    const commitProfileId = createId("browserProfile");
    const commitBinding = {
      ...f.binding,
      profileId: commitProfileId,
      bindingId: crypto.randomUUID(),
    };
    const commitSessionId = `bsn_${crypto.randomUUID()}`;
    const commitSurfaceId = createLocalTabId();
    snapshot.browserProfiles.push({
      id: commitProfileId,
      name: "Committed iOS",
      homeRunnerId: f.manager.runnerId,
    });
    await f.attach({
      sessionId: commitSessionId,
      initialSurfaceId: commitSurfaceId,
      identity: {
        kind: "profile-local",
        binding: commitBinding,
        initialized: false,
        readyUrl: "https://host.test/ready",
      },
    });
    expect(localBrowserProfileIds(f.host).has(commitProfileId)).toBe(true);

    // Simulate iOS reconnect before didCommit: native listProfiles omits the uninitialized profile.
    const listSpy = vi
      .spyOn(f.native, "listProfiles")
      .mockResolvedValueOnce([{ phase: "ready", binding: f.binding }]);
    await f.disconnect();
    await f.relayConnect();
    listSpy.mockRestore();
    expect(localBrowserProfileIds(f.host).has(commitProfileId)).toBe(false);

    // Native WebView commits first navigation -> marks store initialized and emits navigationCommitted.
    const tabRecord = f.native.tabs.get(commitSurfaceId)!;
    await f.native.emit({
      type: "navigationCommitted",
      epoch: f.native.epoch,
      sessionId: commitSessionId,
      tabId: commitSurfaceId,
      generation: tabRecord.metadata.generation,
      navigationId: "nav-1",
      metadata: {
        ...tabRecord.metadata,
        revision: tabRecord.metadata.revision + 1,
        url: "https://example.com/",
        title: "Example",
        loading: false,
        documentId: "doc-committed-1",
      },
    });
    expect(localBrowserProfileIds(f.host).has(commitProfileId)).toBe(true);
    const local = openOnPhone(f.host, {
      kind: "page",
      profileId: commitProfileId,
      url: "https://example.com/second",
    })!;
    expect(local).not.toBeNull();
    await local.opened;
    expect(f.manager.getTabPresentation(local.tabId)).toMatchObject({
      profileId: commitProfileId,
      isGuest: false,
    });

    // 3. A generic forbidden refusal (no storage-unavailable reason) preserves readiness.
    const genericSpy = vi
      .spyOn(f.native, "createLocalTab")
      .mockRejectedValueOnce(new PhoneBrowserError("forbidden", "Not permitted right now."));
    const genericFailed = openOnPhone(f.host, {
      kind: "page",
      profileId: commitProfileId,
      url: "https://example.com/generic",
    })!;
    await expect(genericFailed.opened).rejects.toMatchObject({ code: "forbidden" });
    genericSpy.mockRestore();
    expect(localBrowserProfileIds(f.host).has(commitProfileId)).toBe(true);

    // 4. A confirmed missing-storage refusal invalidates readiness immediately, and a later
    //    navigationCommitted on an existing tab cannot resurrect the invalidated profile.
    const missingSpy = vi
      .spyOn(f.native, "createLocalTab")
      .mockRejectedValueOnce(
        new PhoneBrowserError(
          "forbidden",
          "The browser profile is missing from this phone.",
          "profile-missing",
        ),
      );
    const failedOpen = openOnPhone(f.host, {
      kind: "page",
      profileId: commitProfileId,
      url: "https://example.com/third",
    })!;
    expect(failedOpen).not.toBeNull();
    await expect(failedOpen.opened).rejects.toMatchObject({
      code: "forbidden",
      reason: "profile-missing",
    });
    missingSpy.mockRestore();
    expect(localBrowserProfileIds(f.host).has(commitProfileId)).toBe(false);
    await f.native.emit({
      type: "navigationCommitted",
      epoch: f.native.epoch,
      sessionId: commitSessionId,
      tabId: commitSurfaceId,
      generation: tabRecord.metadata.generation,
      navigationId: "nav-2",
      metadata: {
        ...tabRecord.metadata,
        revision: tabRecord.metadata.revision + 2,
        url: "https://example.com/later",
        title: "Later",
        loading: false,
        documentId: "doc-committed-2",
      },
    });
    expect(localBrowserProfileIds(f.host).has(commitProfileId)).toBe(false);
    expect(
      openOnPhone(f.host, {
        kind: "page",
        profileId: commitProfileId,
        url: "https://example.com/fourth",
      }),
    ).toBeNull();
  } finally {
    f.detach();
  }
});

it("keeps a saved tab's title when its woken page has no title yet", async () => {
  const f = await fixture();
  try {
    const now = new Date().toISOString();
    const row = TabSchema.parse({
      tabId: createLocalTabId(),
      kind: "page",
      computer: { computerId: f.guest.computerId, name: "Phone" },
      state: "unavailable",
      unavailableCode: "computer-offline",
      unavailableReason: "This computer is offline.",
      title: "Saved Article",
      url: "https://saved.example/article",
      groupId: null,
      openedBy: "person",
      usedBy: [],
      profile: { profileId: f.binding.profileId, name: "Saved" },
      generation: 1,
      createdAt: now,
      updatedAt: now,
    });
    f.tabs.seed({
      tabs: [row],
      layout: { revision: 2, items: [{ kind: "tab", tabId: row.tabId }] },
      complete: true,
    });
    reopenOnPhone(f.host, row);
    await vi.waitFor(() => expect(f.native.tabs.has(row.tabId)).toBe(true));
    const page = f.native.tabs.get(row.tabId)!;
    page.metadata = {
      ...page.metadata,
      revision: page.metadata.revision + 1,
      url: "https://saved.example/article",
      title: "",
      loading: false,
      pendingUrl: null,
    };
    await f.native.emit({
      type: "tabChanged",
      epoch: f.native.epoch,
      sessionId: page.sessionId,
      tabId: row.tabId,
      generation: page.metadata.generation,
      metadata: page.metadata,
    });
    expect(f.tabs.get(row.tabId)?.title).toBe("Saved Article");
    expect(f.tabs.deviceTabs!.records.get(row.tabId)).toMatchObject({
      tab: { title: "Saved Article" },
    });
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync.mock.calls[0]![0].tabs[0]?.title).toBe("Saved Article");
  } finally {
    f.detach();
  }
});

it("ends a tab whose profile an older Home deleted, and tells of the others", async () => {
  const f = await fixture();
  try {
    const now = new Date().toISOString();
    const goneProfileId = createId("browserProfile");
    const makeSaved = (tabId: TabId, profileId: typeof f.binding.profileId) =>
      TabSchema.parse({
        tabId,
        kind: "page",
        computer: { computerId: f.guest.computerId, name: "Phone" },
        state: "open",
        title: "Tab",
        url: "https://saved.example/",
        groupId: null,
        openedBy: "person",
        usedBy: [],
        profile: { profileId, name: "Profile" },
        generation: 1,
        createdAt: now,
        updatedAt: now,
      });
    const good = makeSaved(createLocalTabId(), f.binding.profileId);
    const bad = makeSaved(createLocalTabId(), goneProfileId);
    f.tabs.updateDeviceTabs((d) => {
      opened(d, good);
      opened(d, bad);
    });
    const snapshot = f.host.getSnapshot() as unknown as {
      tabCloseGenerationAvailable?: boolean;
      loadedResources: string[];
    };
    snapshot.tabCloseGenerationAvailable = false;
    snapshot.loadedResources = ["browser-profile"];
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync).toHaveBeenCalledOnce();
    expect(f.sync.mock.calls[0]![0].tabs.map((t) => t.tabId)).toEqual([good.tabId]);
    expect(f.tabs.strip.ordered).toEqual([good.tabId]);
  } finally {
    f.detach();
  }
});

it("has the Home's tabs and an older one's profiles read while no screen asks for them", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const home = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  let watched: readonly string[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://home",
    capabilities: [],
    fetch: home.fetch,
    webSocketFactory: () => {
      const socket = home.connect();
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        const { interests } = JSON.parse(String(data)) as { interests?: readonly string[] };
        watched = interests ?? watched;
        send(data);
      };
      return socket;
    },
  });
  const browser = new ModelBrowser(RunnerIdSchema.parse(createId("runner")), []);
  const detach = bindLocalTabs(client, "home", browser as unknown as PhoneBrowserManager);
  try {
    await client.load();
    // What was read in passing is let go by then.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(watched.toSorted()).toEqual(["browser-profile", "machine", "tab", "tab-layout"]);
  } finally {
    detach();
    client.dispose();
    home.dispose();
  }
});

it("aborts a hung sync on disconnect and delivers close receipts across reconnect", async () => {
  const f = await fixture(true);
  try {
    const target = { kind: "page" as const, profileId: f.binding.profileId, url: f.guest.url };
    const { tabId, opened } = openOnPhone(f.host, target)!;
    await opened;
    await vi.advanceTimersByTimeAsync(100);
    f.tabs.replaceCurrent({
      tabs: [f.tabs.get(tabId)!],
      layout: { revision: 2, items: [{ kind: "tab", tabId }] },
      complete: true,
    });
    f.sync.mockClear();

    const receipt = vi.fn();
    onLocalCloseSynced(f.host, tabId, receipt);
    let aborted = false;
    const hung = Promise.withResolvers<Awaited<ReturnType<HostClient["syncLocalTabs"]>>>();
    const syncWithSignal = vi
      .spyOn(f.host, "syncLocalTabs")
      .mockImplementationOnce(async (_input, options) => {
        options?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return hung.promise;
      });

    await closeOnPhone(f.host, tabId);
    await vi.advanceTimersByTimeAsync(100);
    expect(syncWithSignal).toHaveBeenCalledOnce();
    expect(receipt).not.toHaveBeenCalled();

    // Disconnect aborts the hung sync; reconnect starts fresh and settles close via layout.
    f.connect(false);
    expect(aborted).toBe(true);
    syncWithSignal.mockRestore();
    f.sync.mockResolvedValueOnce({
      tabs: [],
      layout: { revision: 3, items: [] },
      closeTabIds: [],
    });
    f.connect(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync).toHaveBeenCalledOnce();
    expect(receipt).toHaveBeenCalledOnce();
  } finally {
    f.detach();
  }
});

/** An agent's page in this phone's own profile, which the Home runs, moved on from where it began. */
async function agentPage(generation = 1) {
  const f = await fixture(true);
  await f.relayConnect();
  const url = "https://agent.example/start";
  const run = async () => {
    const tabId = createLocalTabId();
    const sessionId = `bsn_${crypto.randomUUID()}`;
    await f.attach({
      sessionId,
      initialSurfaceId: tabId,
      identity: { kind: "profile-local", binding: f.binding, initialized: true, readyUrl: url },
      initialNavigation: { operationKey: `agent-nav-${tabId}`, url },
    });
    return { tabId, sessionId };
  };
  const { tabId, sessionId } = await run();
  const now = new Date().toISOString();
  const row = TabSchema.parse({
    tabId,
    kind: "page",
    computer: { computerId: f.guest.computerId, name: "Phone" },
    state: "open",
    title: "Agent Start",
    url,
    groupId: null,
    openedBy: "person",
    usedBy: [],
    profile: { profileId: f.binding.profileId, name: "Saved" },
    generation,
    createdAt: now,
    updatedAt: now,
  });
  const layout: TabLayout = { revision: 2, items: [{ kind: "tab", tabId }] };
  f.tabs.replaceCurrent({ tabs: [row], layout, complete: true });
  const page = f.native.tabs.get(tabId)!;
  const event = { epoch: f.native.epoch, sessionId, tabId, generation: page.metadata.generation };
  const move = async (to: string, title: string) => {
    const { metadata } = page;
    const revision = metadata.revision + 1;
    page.metadata = { ...metadata, revision, url: to, title, loading: false, pendingUrl: null };
    await f.native.emit({ type: "tabChanged", ...event, metadata: page.metadata });
  };
  await move("https://agent.example/moved", "Agent Moved");
  await vi.advanceTimersByTimeAsync(150);
  const end = async () => {
    f.native.tabs.delete(tabId);
    await f.native.emit({ type: "closed", ...event });
    await vi.advanceTimersByTimeAsync(150);
  };
  /** The Home's list once the tab was closed and opened again elsewhere, in one step of its own. */
  const reopened = (patch: Pick<Tab, "generation" | "title" | "url">) =>
    f.tabs.replaceCurrent({ tabs: [{ ...row, ...patch }], layout, complete: true });
  return { ...f, end, move, reopened, row, run, tabId };
}

it("notes where an agent's page goes, and leaves telling the Home to that page", async () => {
  const f = await agentPage();
  try {
    const moved = { url: "https://agent.example/moved", title: "Agent Moved" };
    expect(f.tabs.deviceTabs!.records.get(f.tabId)).toMatchObject({ tab: moved });
    expect(f.sync).not.toHaveBeenCalled();
    // An older row the Home sent does not take it back.
    f.tabs.replaceRows([f.row], true);
    expect(f.tabs.get(f.tabId)).toMatchObject(moved);
    // Once the page is gone, what the Home has otherwise is this phone's to tell.
    await f.end();
    expect(f.sync).toHaveBeenCalledOnce();
    expect(f.sync.mock.calls[0]![0].tabs).toMatchObject([{ tabId: f.tabId, ...moved }]);
  } finally {
    f.detach();
  }
});

it("does not bring back a tab the Home ended while an agent's page of it runs on", async () => {
  const f = await agentPage();
  try {
    f.tabs.replaceLayout({ revision: 3, items: [] });
    await f.move("https://agent.example/again", "Agent Again");
    expect(f.tabs.strip.ordered).toEqual([]);
    expect(f.tabs.deviceTabs!.records.size).toBe(0);
  } finally {
    f.detach();
  }
});

it("does not take a tab opened again elsewhere back to where an agent's page still is", async () => {
  const f = await agentPage();
  try {
    const again = { generation: 3, title: "Again", url: "https://again.example/" };
    f.reopened(again);
    // The Home ends the page over another connection, and it can go on until then.
    await f.move("https://agent.example/late", "Late");
    expect(f.tabs.get(f.tabId)).toMatchObject(again);
    expect(f.tabs.deviceTabs!.records.get(f.tabId)).toMatchObject({ tab: again });
    await f.end();
    expect(f.tabs.get(f.tabId)).toMatchObject(again);
    expect(f.sync).not.toHaveBeenCalled();
  } finally {
    f.detach();
  }
});

it("keeps where an agent's page is when the disk still has its tab from before", async () => {
  const f = await agentPage(3);
  try {
    // Another client of the same phone, which reads the disk only now.
    f.tabs.clear();
    const before = { generation: 1, title: "Before", url: "https://before.example/" };
    f.tabs.restoreDeviceTabs(
      SavedTabsSchema.parse({
        tabs: [],
        layout: { revision: 0, items: [] },
        records: [{ closed: false, tab: { ...f.row, ...before } }],
      }),
    );
    await vi.advanceTimersByTimeAsync(150);
    const moved = { generation: 3, title: "Agent Moved", url: "https://agent.example/moved" };
    expect(f.tabs.get(f.tabId)).toMatchObject(moved);
  } finally {
    f.detach();
  }
});

it("tells each agent's page from its tab opened again, also as another one moves", async () => {
  const f = await agentPage();
  try {
    const { tabId } = await f.run();
    const list = (revision: number, patch: Partial<Tab> = {}) =>
      f.tabs.replaceCurrent({
        tabs: [f.row, { ...f.row, tabId, ...patch }],
        layout: {
          revision,
          items: [f.tabId, tabId].map((each) => ({ kind: "tab" as const, tabId: each })),
        },
        complete: true,
      });
    list(3);
    const again = { generation: 3, title: "Again", url: "https://again.example/" };
    list(4, again);
    await f.move("https://agent.example/on", "On");
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(f.tabId)?.title).toBe("On");
    expect(f.tabs.get(tabId)).toMatchObject(again);
  } finally {
    f.detach();
  }
});

it("follows the Home where an agent's page of a tab opened again came before the list", async () => {
  const f = await agentPage();
  try {
    f.reopened({ generation: 3, title: "Agent Moved", url: "https://agent.example/moved" });
    const on = { title: "On", url: "https://agent.example/on" };
    await f.move(on.url, on.title);
    f.reopened({ generation: 3, ...on });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.tabs.get(f.tabId)).toMatchObject({ generation: 3, ...on });
    await f.end();
    expect(f.tabs.get(f.tabId)).toMatchObject({ generation: 3, ...on });
    expect(f.sync).not.toHaveBeenCalled();
  } finally {
    f.detach();
  }
});

it("re-declares once when a disagreeing Home row arrives, without looping on a normalizing Home", async () => {
  const f = await fixture(true);
  try {
    const target = {
      kind: "page" as const,
      profileId: f.binding.profileId,
      url: "https://site.example/current",
    };
    const { tabId, opened } = openOnPhone(f.host, target)!;
    await opened;
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sync).toHaveBeenCalledOnce();
    const row = f.tabs.get(tabId)!;
    f.tabs.replaceCurrent({
      tabs: [{ ...row, url: "https://site.example/current", title: row.title }],
      layout: { revision: 2, items: [{ kind: "tab", tabId }] },
      complete: true,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(f.sync).toHaveBeenCalledOnce();

    // A stale request from a dead connection overwrote Home -> Home sends a changed row -> self-heal once.
    f.tabs.replaceRows([{ ...row, url: "https://site.example/stale", title: "Stale" }], true);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.sync).toHaveBeenCalledTimes(2);
    expect(f.sync.mock.calls[1]![0].tabs[0]?.url).toBe("https://site.example/current");

    // A Home that stores the URL slightly differently (e.g. normalized) causes at most one re-send, never a loop.
    f.sync.mockImplementation(async () => ({
      tabs: [{ ...row, url: "https://site.example/current/", title: row.title }],
      layout: { revision: 3, items: [{ kind: "tab", tabId }] },
      closeTabIds: [],
    }));
    f.tabs.replaceRows([{ ...row, url: "https://site.example/current/", title: row.title }], true);
    await vi.advanceTimersByTimeAsync(150);
    expect(f.sync).toHaveBeenCalledTimes(3);
    f.tabs.replaceRows([{ ...row, url: "https://site.example/current/", title: row.title }], true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.sync).toHaveBeenCalledTimes(3);
  } finally {
    f.detach();
  }
});
