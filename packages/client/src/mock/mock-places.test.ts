import {
  BrowserSurfaceIdSchema,
  DeviceIdSchema,
  guestTabPinWords,
  pinnedTabIds,
  pinnedTabsFullWords,
  pinnedTabsMax,
  tabLayoutIds,
  type TabId,
} from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { MockHostClient } from "./mock-host-client.js";
import { unwrapRpcResult } from "../host/host-session-client.js";
import { placeList } from "../host/places.js";
import { replyPlaces } from "../host/surfaces.js";

/** The browser session this device is shown a page tab through. */
async function pageSession(client: MockHostClient, tabId: TabId) {
  const viewer = await client.activateTab(tabId);
  if (viewer.kind !== "page") throw new Error("Expected a page viewer");
  return { sessionId: viewer.sessionId, tabId: viewer.surfaceId };
}

describe("moving mock workspace", () => {
  it("opens a blank page from the browser menu and navigates it in its original profile", async () => {
    const client = new MockHostClient({ latencyMs: 0 });
    try {
      await client.load();
      const profile = [...client.getSnapshot().tabs.rows.values()].find(
        (tab) => tab.kind === "page" && tab.profile,
      )!.profile!;
      const opened = await client.openTab({
        kind: "page",
        profileId: profile.profileId,
        url: "about:blank",
        viewport: { width: 382, height: 639 },
      });
      expect(opened).toMatchObject({
        profile: { profileId: profile.profileId },
        url: "about:blank",
      });
      const { sessionId, tabId } = await pageSession(client, opened.tabId);
      const release = client.retainBrowserViewer(sessionId, tabId);
      const surfaceId = BrowserSurfaceIdSchema.parse(tabId);
      const target = { kind: "browser" as const, sessionId, surfaceId };
      expect(client.mockMediaPicture(target)?.geometry).toMatchObject({
        viewportWidth: 382,
        viewportHeight: 639,
      });
      expect(client.browserViewerSurface(sessionId, tabId)).toMatchObject({ sizeOwner: "none" });
      client.sendBrowserCommand(sessionId, {
        type: "viewport.follow",
        surfaceId,
        width: 382,
        height: 639,
        mobile: true,
      });
      expect(client.browserViewerSurface(sessionId, tabId)).toMatchObject({
        mobileViewport: true,
        sizeOwner: "self",
      });
      client.sendBrowserCommand(sessionId, {
        type: "navigation.go",
        surfaceId,
        typed: true,
        url: "https://example.org/",
      });
      expect(client.getSnapshot().tabs.get(opened.tabId)?.url).toBe("https://example.org/");
      release();
    } finally {
      client.dispose();
    }
  });

  it("moves cursors independently, churns tabs and shares targeted demand", async () => {
    vi.useFakeTimers();
    const client = new MockHostClient({ latencyMs: 0, now: () => new Date(Date.now()) });
    try {
      const loading = client.load();
      await vi.advanceTimersByTimeAsync(0);
      await loading;
      const places = placeList(client.getSnapshot());
      const snapshot = client.getSnapshot();
      const runOf = ({ owner }: (typeof places)[number]["occupants"][number]) =>
        owner.kind === "task"
          ? snapshot.runQueue.find(
              (run) => run.threadId === owner.threadId && run.status === "running",
            )
          : undefined;
      const browser = places.find((place) => place.kind === "page" && place.occupants.some(runOf))!;
      const homeRun = browser.occupants.map(runOf).find(Boolean)!;
      expect(client.runPlace(homeRun.id)).toMatchObject({
        runId: homeRun.id,
        data: { tabId: browser.key, title: browser.title },
      });
      expect(client.placeActivity(browser.key)[0]?.runId).toBe(homeRun.id);
      expect(
        replyPlaces({ runId: homeRun.id, work: [] }, snapshot.browserUses, snapshot),
      ).toContainEqual(
        expect.objectContaining({ destination: browser.destination, title: browser.title }),
      );
      const { sessionId, tabId } = await pageSession(client, browser.key);
      const updates = vi.fn();
      client.subscribePlaceActivity(browser.key, updates);
      const first = client.placeActivity(browser.key)[0];
      vi.advanceTimersByTime(250);
      expect(client.placeActivity(browser.key)[0]?.seq).toBeGreaterThan(first?.seq ?? 0);
      expect(updates).toHaveBeenCalled();
      const releaseA = client.retainBrowserWatch(sessionId, tabId);
      const releaseB = client.retainBrowserWatch(sessionId, tabId);
      expect(
        client.mockMediaPicture({ kind: "browser", sessionId, surfaceId: tabId })?.geometry
          .surfaceId,
      ).toBe(tabId);
      // A page given a new size draws in new geometry, and its agents' pointers follow it.
      client.sendBrowserCommand(sessionId, {
        type: "viewport.follow",
        surfaceId: BrowserSurfaceIdSchema.parse(tabId),
        width: 700,
        height: 500,
      });
      vi.advanceTimersByTime(250);
      const resized = client.mockMediaPicture({
        kind: "browser",
        sessionId,
        surfaceId: tabId,
      })!.geometry;
      expect(resized.geometryRevision).toBeGreaterThan(1);
      expect(client.placeActivity(browser.key)[0]?.geometryRevision).toBe(resized.geometryRevision);
      releaseA();
      expect(
        client.mockMediaPicture({ kind: "browser", sessionId, surfaceId: tabId }),
      ).not.toBeNull();
      releaseB();
      expect(client.mockMediaPicture({ kind: "browser", sessionId, surfaceId: tabId })).toBeNull();
      vi.advanceTimersByTime(8000);
      expect(placeList(client.getSnapshot()).map((place) => place.key)).not.toEqual(
        places.map((place) => place.key),
      );
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });
  it("keeps a watched tab's picture until its page, size or crop changes", async () => {
    vi.useFakeTimers();
    const client = new MockHostClient({ latencyMs: 0, now: () => new Date(Date.now()) });
    try {
      const loading = client.load();
      await vi.advanceTimersByTimeAsync(0);
      await loading;
      const [one] = placeList(client.getSnapshot()).filter((place) => place.kind === "page");
      const { sessionId, tabId } = await pageSession(client, one!.key);
      const release = client.retainBrowserWatch(sessionId, tabId);
      const shown = client.mockMediaPicture({ kind: "browser", sessionId, surfaceId: tabId });
      expect(client.browserWatchState(sessionId, tabId)).toMatchObject({ status: "live" });
      // The world moving on draws nothing new for a page that did not change.
      vi.advanceTimersByTime(1_000);
      expect(client.mockMediaPicture({ kind: "browser", sessionId, surfaceId: tabId })).toBe(shown);
      client.sendBrowserCommand(sessionId, {
        type: "viewport.follow",
        surfaceId: BrowserSurfaceIdSchema.parse(tabId),
        width: 640,
        height: 480,
      });
      expect(client.mockMediaPicture({ kind: "browser", sessionId, surfaceId: tabId })).not.toBe(
        shown,
      );
      release();
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });
  it("drops a stopped Run's place without publishing new activity", async () => {
    vi.useFakeTimers();
    const client = new MockHostClient({ latencyMs: 0, now: () => new Date(Date.now()) });
    try {
      const loading = client.load();
      await vi.advanceTimersByTimeAsync(0);
      await loading;
      const threadId = client.getSnapshot().threads[0]!.id!;
      const runId = client.getSnapshot().runQueue.find((run) => run.threadId === threadId)!.id;
      const latest = client.runPlace(runId)!;
      expect(latest.runId).toBeTruthy();
      await client.stopRun(threadId);
      await vi.advanceTimersByTimeAsync(250);
      expect(client.runPlace(runId)).toBeNull();
      expect(client.placeActivity(latest.data.tabId)).toEqual([]);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });
  /*
   * Ways a scripted world can fail a journey: it keeps moving or expiring
   * cursors on its own; a notice it is given is dropped; a Run that ends
   * leaves its cursor; a cropped picture does not say what it shows.
   */
  it("moves cursors only as a journey tells it, until their Run ends", async () => {
    vi.useFakeTimers();
    const client = new MockHostClient({ latencyMs: 0, now: () => new Date(Date.now()) });
    try {
      const loading = client.load();
      await vi.advanceTimersByTimeAsync(0);
      await loading;
      const snapshot = client.getSnapshot();
      const places = placeList(snapshot);
      const script = client.scriptPlaces();
      vi.advanceTimersByTime(1_000);
      expect(places.flatMap((place) => client.placeActivity(place.key))).toEqual([]);
      const page = places.find((place) => place.kind === "page" && place.occupants.length === 0)!;
      const { sessionId, tabId } = await pageSession(client, page.key);
      const run = snapshot.runQueue.find(
        (candidate) =>
          candidate.status === "running" && candidate.threadId !== snapshot.threads[0]!.id,
      )!;
      script.apply({
        type: "host.place-activity",
        activity: {
          tabId,
          threadId: run.threadId,
          runId: run.id,
          generation: 1,
          seq: 1,
          order: 1,
          at: Date.now(),
          expiresAt: Date.now() + 15_000,
          pointer: { x: 0.25, y: 0.5 },
          geometryRevision: 1,
        },
      });
      vi.advanceTimersByTime(60_000);
      expect(client.placeActivity(page.key)).toEqual([
        expect.objectContaining({ runId: run.id, pointer: { x: 0.25, y: 0.5 } }),
      ]);
      const release = client.retainBrowserWatch(sessionId, tabId);
      script.crop(sessionId, tabId, { width: 480, height: 600 });
      expect(
        client.mockMediaPicture({ kind: "browser", sessionId, surfaceId: tabId })?.geometry.capture,
      ).toMatchObject({
        width: 480,
        height: 600,
      });
      release();
      await client.stopRun(run.threadId);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.placeActivity(page.key)).toEqual([]);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });
});

// Failure modes: the mock demos only pages; a command changes the list without the
// layout following; a closed tab comes back elsewhere; an app opens a second tab.
it("moves a mixed list of page, window, phone and app tabs through the tab commands", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const tabs = client.getSnapshot().tabs;
    const group = tabs.layout.items.find((item) => item.kind === "group");
    if (group?.kind !== "group") throw new Error("Expected a seeded group");
    expect(new Set(group.group.tabIds.map((id) => tabs.get(id)?.kind))).toEqual(
      new Set(["page", "window", "phone", "plugin"]),
    );
    const order = () => tabLayoutIds(client.getSnapshot().tabs.layout);
    const loose = order().filter((id) => !group.group.tabIds.includes(id));
    const moved = loose[0]!;
    await client.organizeTabs({ tabIds: [moved], group: { groupId: group.group.groupId } });
    expect(client.getSnapshot().tabs.get(moved)?.groupId).toBe(group.group.groupId);
    await client.organizeTabs({ tabIds: [moved], group: null });
    expect(client.getSnapshot().tabs.get(moved)?.groupId).toBeNull();

    const before = order();
    const closing = group.group.tabIds[1]!;
    const closed = await client.closeTabs([closing]);
    expect(closed.closed).toEqual([closing]);
    expect(client.getSnapshot().tabs.get(closing)).toBeUndefined();
    const reopened = await client.reopenTab();
    expect(reopened.tabId).toBe(closing);
    expect(order()).toEqual(before);

    await client.updateTabGroup({ groupId: group.group.groupId, collapsed: true });
    expect(
      client.getSnapshot().tabs.strip.visible.some((id) => group.group.tabIds.includes(id)),
    ).toBe(false);
    await client.deleteTabGroup(group.group.groupId);
    expect(client.getSnapshot().tabs.layout.items.some((item) => item.kind === "group")).toBe(
      false,
    );
    // Ungrouping keeps every tab, in place.
    expect(order()).toEqual(before);

    const listed = unwrapRpcResult(await client.rpc["plugins.installed.list"]({ hasPage: true }));
    const plugin = listed.plugins!.find(
      (candidate) => ![...tabs.rows.values()].some((tab) => tab.pluginId === candidate.id),
    )!;
    const opened = await client.openTab({ kind: "plugin", pluginId: plugin.id });
    expect(order().at(-1)).toBe(opened.tabId);
    expect((await client.openTab({ kind: "plugin", pluginId: plugin.id })).tabId).toBe(
      opened.tabId,
    );
    expect(await client.activateTab(opened.tabId)).toEqual({ kind: "plugin", pluginId: plugin.id });
  } finally {
    client.dispose();
  }
});

// Failure mode: the mock draws no picture or still of a window tab, so mock mode cannot show a
// Run page at a Mac app the way a real Home's media plane does; or it draws a phone tab the Home
// refuses, so mock mode shows a phone Run picture a real Home never would.
it("draws a window tab by its tab source while it is open, and serves its still", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const tabs = client.getSnapshot().tabs;
    for (const kind of ["window"] as const) {
      const tab = [...tabs.rows.values()].find((row) => row.kind === kind)!;
      const target = { kind: "display", source: { kind: "tab", tabId: tab.tabId } } as const;
      const picture = client.mockMediaPicture(target);
      expect(picture?.geometry).toMatchObject({ rasterWidth: 960, rasterHeight: 600 });
      expect(client.mockMediaPicture(target)).toBe(picture);
      expect((await client.readBrowserTabStill(tab.tabId)).still).toMatchObject({
        width: 960,
        height: 600,
      });
      const changed = vi.fn();
      const stop = client.subscribeMockMedia(target, changed);
      // Asleep, the Home has no live source: no picture, and the still stands in.
      tabs.replaceRows(
        [...tabs.rows.values()].map((row) =>
          row.tabId === tab.tabId ? { ...row, state: "asleep" as const } : row,
        ),
        true,
      );
      expect(changed).toHaveBeenCalled();
      expect(client.mockMediaPicture(target)).toBeNull();
      expect((await client.readBrowserTabStill(tab.tabId)).still).not.toBeNull();
      stop();
    }
    // As on the Home, a phone is not on the media plane: no tab-source picture and no still.
    const phone = [...tabs.rows.values()].find(
      (row) => row.kind === "phone" && row.state === "open",
    )!;
    expect(
      client.mockMediaPicture({ kind: "display", source: { kind: "tab", tabId: phone.tabId } }),
    ).toBeNull();
    expect((await client.readBrowserTabStill(phone.tabId)).still).toBeNull();
    // A task session with no app is a whole display or a phone, drawn by its display socket.
    expect(
      client.mockMediaPicture({
        kind: "display",
        source: { kind: "task-session", sessionId: "cus_1" },
      }),
    ).toBeNull();
    const pluginTab = [...tabs.rows.values()].find((row) => row.kind === "plugin")!;
    expect((await client.readBrowserTabStill(pluginTab.tabId)).still).toBeNull();
  } finally {
    client.dispose();
  }
});

// Failure mode: a task's Watch of a Mac window or a Take over draws nothing in mock mode, or its
// picture's capture generation moves past the mock control socket's one, so input is gated off.
it("draws a task's window and an owner view as the Home resolves them to a window tab", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const { machines, tabs } = client.getSnapshot();
    const tab = [...tabs.rows.values()].find(
      (row) => row.kind === "window" && row.state === "open",
    )!;
    if (tab.kind !== "window") throw new Error("Expected a window tab");
    const machine = machines.find(({ id }) => id === tab.computer.computerId)!;
    const appKey = tab.bundleId!.toLowerCase();
    const session = machine.computerUse!.sessions.find(({ windows }) =>
      windows?.some((window) => window.appKey === appKey),
    )!;
    const tabTarget = { kind: "display", source: { kind: "tab", tabId: tab.tabId } } as const;
    const watch = {
      kind: "display",
      source: { kind: "task-session", sessionId: session.sessionId, appKey },
    } as const;
    // Until the session's Run is in that window, its Watch names no window.
    expect(client.mockMediaPicture(watch)).toBeNull();
    const changed = vi.fn();
    const stop = client.subscribeMockMedia(watch, changed);
    const { runId, owner } = session;
    if (runId === null || owner.kind !== "task") throw new Error("Expected a task's session");
    client.enterPlace(runId, owner.threadId, {
      place: { kind: "app", machineId: DeviceIdSchema.parse(machine.id), appKey },
      title: tab.title,
      site: null,
    });
    expect(client.runPlace(runId)?.data.tabId).toBe(tab.tabId);
    expect(changed).toHaveBeenCalled();
    const picture = client.mockMediaPicture(watch);
    expect(picture?.image).toBe(client.mockMediaPicture(tabTarget)?.image);
    expect(picture?.geometry).toMatchObject({ rasterWidth: 960, geometryRevision: 1 });
    expect(client.mockMediaPicture(watch)).toBe(picture);
    // Another app on that computer, or the session without an app, is not this window.
    expect(
      client.mockMediaPicture({
        kind: "display",
        source: { kind: "task-session", sessionId: session.sessionId, appKey: "com.example.other" },
      }),
    ).toBeNull();
    expect(
      client.mockMediaPicture({
        kind: "display",
        source: { kind: "task-session", sessionId: session.sessionId },
      }),
    ).toBeNull();

    // A new picture of the window moves its tab's revision, never the control generation.
    changed.mockClear();
    tabs.replaceRows(
      [...tabs.rows.values()].map((row) =>
        row.tabId === tab.tabId ? { ...row, title: "Launch brief" } : row,
      ),
      true,
    );
    expect(changed).toHaveBeenCalled();
    expect(client.mockMediaPicture(tabTarget)?.geometry.geometryRevision).toBeGreaterThan(1);
    const renamed = client.mockMediaPicture(watch);
    expect(renamed).not.toBe(picture);
    expect(renamed?.image).toBe(client.mockMediaPicture(tabTarget)?.image);
    expect(renamed?.geometry.geometryRevision).toBe(1);
    expect(client.mockMediaPicture(watch)).toBe(renamed);
    // Asleep, the window has no live picture; awake again, it is the same picture as before.
    const setState = (state: "open" | "asleep") =>
      tabs.replaceRows(
        [...tabs.rows.values()].map((row) => (row.tabId === tab.tabId ? { ...row, state } : row)),
        true,
      );
    changed.mockClear();
    setState("asleep");
    expect(changed).toHaveBeenCalled();
    expect(client.mockMediaPicture(watch)).toBeNull();
    setState("open");
    expect(client.mockMediaPicture(watch)).toBe(renamed);
    stop();
    changed.mockClear();
    tabs.replaceRows([...tabs.rows.values()], true);
    expect(changed).not.toHaveBeenCalled();

    // Take over: the owner view names the window tab viewed under it, at its generation only.
    const viewer = await client.activateTab(tab.tabId);
    if (viewer.kind !== "window") throw new Error("Expected a window view");
    const { viewId, generation } = viewer.view;
    const ownerView = {
      kind: "display",
      source: { kind: "owner-view", viewId, generation },
    } as const;
    const owned = client.mockMediaPicture(ownerView);
    expect(owned).toBe(renamed);
    expect(owned?.geometry.geometryRevision).toBe(1);
    expect(client.mockMediaPicture(ownerView)).toBe(owned);
    expect(
      client.mockMediaPicture({
        kind: "display",
        source: { kind: "owner-view", viewId, generation: generation + 1 },
      }),
    ).toBeNull();
  } finally {
    client.dispose();
  }
});

// Failure modes: the mock accepts an anchor the Host refuses, or keeps a group in place that
// the Host moves, so a drop the sidebar offers lands differently against the real Host.
it("keeps pins as the Host does: first, in order, up to the limit, and back where they were", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    await client.load();
    const layout = () => client.getSnapshot().tabs.layout;
    const rows = () => [...client.getSnapshot().tabs.rows.values()];
    const pins = () => pinnedTabIds(layout());
    const pin = (tabId: TabId, beforeTabId?: TabId) =>
      client.organizeTabs({
        group: null,
        pinned: true,
        tabIds: [tabId],
        ...(beforeTabId ? { beforeTabId } : {}),
      });
    const named = (title: string) => rows().find((tab) => tab.title === title)!.tabId;
    const [grouped, page, phone] = ["Launch plan", "Le Petit Jardin", "Pixel 7"].map(named);
    expect(client.getSnapshot().tabPinsAvailable).toBe(true);
    await pin(page!);
    await pin(grouped!);
    await pin(phone!, page!);
    expect(pins()).toEqual([phone, page, grouped]);
    expect(tabLayoutIds(layout()).slice(0, 3)).toEqual(pins());
    await client.closeTabs([page!]);
    expect(pins()).toEqual([phone, grouped]);
    expect((await client.reopenTab(page!))?.tabId).toBe(page);
    expect(pins()).toEqual([phone, page, grouped]);
    await expect(
      pin(rows().find((tab) => tab.kind === "page" && tab.profile === null)!.tabId),
    ).rejects.toThrow(guestTabPinWords);
    const profileId = rows().find((tab) => tab.kind === "page" && tab.profile)!.profile!.profileId;
    const open = async (at: number) =>
      (await client.openTab({ kind: "page", profileId, url: `https://${at}.example/` })).tabId;
    while (pins().length < pinnedTabsMax) await pin(await open(pins().length));
    await expect(pin(await open(99))).rejects.toThrow(pinnedTabsFullWords);
    await client.organizeTabs({ group: null, pinned: false, tabIds: [phone!] });
    expect(pins()).toHaveLength(pinnedTabsMax - 1);
    expect(tabLayoutIds(layout()).at(-1)).toBe(phone);
  } finally {
    client.dispose();
  }
});

it("organizes blocks as the Host does: a group's place, a whole group, a foreign anchor", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const layout = () => client.getSnapshot().tabs.layout;
    const shape = () =>
      layout().items.map((item) => (item.kind === "tab" ? item.tabId : item.group.tabIds));
    const group = layout().items.find((item) => item.kind === "group");
    if (group?.kind !== "group") throw new Error("Expected a seeded group");
    const [first, second] = group.group.tabIds;
    const loose = tabLayoutIds(layout()).filter((id) => !group.group.tabIds.includes(id));
    // A loose tab before the group's first member lands just before the group.
    await client.organizeTabs({ tabIds: [loose.at(-1)!], group: null, beforeTabId: first });
    const at = shape().findIndex((item) => Array.isArray(item));
    expect(shape()[at - 1]).toBe(loose.at(-1));
    // The group's own first member, out before the group: its next member names the place.
    await client.organizeTabs({ tabIds: [first!], group: null, beforeTabId: second });
    expect(shape()[at]).toBe(first);
    expect(shape()[at + 1]).toEqual(group.group.tabIds.slice(1));
    // A later member is no top-level anchor.
    await expect(
      client.organizeTabs({ tabIds: [first!], group: null, beforeTabId: group.group.tabIds[2]! }),
    ).rejects.toMatchObject({ code: "conflict" });
    // A whole group with no anchor goes to the end, as one block.
    const members = group.group.tabIds.slice(1);
    await client.organizeTabs({ tabIds: members, group: { groupId: group.group.groupId } });
    expect(shape().at(-1)).toEqual(members);
    expect(tabLayoutIds(layout())).toHaveLength(new Set(tabLayoutIds(layout())).size);
  } finally {
    client.dispose();
  }
});
