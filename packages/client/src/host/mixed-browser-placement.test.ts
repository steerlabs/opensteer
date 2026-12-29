import examples from "../../../protocol/fixtures/frame-v1/from-frame.json" with { type: "json" };
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createId,
  DeviceIdSchema,
  TabIdSchema,
  TabTargetSchema,
  type TabTarget,
} from "@opensteer/core";
import {
  HostedBrowserCommandSchema,
  HostedBrowserEventSchema,
  type HostedBrowserCommand,
} from "@opensteer/protocol/hosted-browser";
import { MockHostClient } from "../mock/mock-host-client.js";
import { BrowserSurfaceIdSchema, createBrowserSessionId } from "@opensteer/protocol";
import { readPageCandidate } from "../composer-shelf/read-place.js";
import { createWorkspaceBrowsers, workspaceBrowsers } from "./browser-controller.js";
import { HostClientRequestError, type BrowserPlacementSummary } from "./client.js";
import { tabSuccessor } from "./tab-strip.js";
import type { HostedBrowserHome, HostedOpenAnswer } from "./hosted-browser-home.js";
import type { HostedFrameHost } from "./hosted-browser-frame.js";

const fixtures = HostedBrowserEventSchema.array().parse(examples);
const [ready, connected, one, two] = fixtures;
const url = "https://example.org/";
const door = "https://frame.example/run/entry.html?ticket=once";
const cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
});

function setup(viaRpc = false) {
  const client = new MockHostClient({ latencyMs: 0 });
  const profileId = createId("browserProfile"),
    paired = createId("browserProfile");
  const computerId = createId("runner"),
    macId = createId("runner");
  const hosted = { browserId: "cloud", profileId, computerId };
  const placement = {
    kind: "runner" as const,
    runtimeId: null,
    environmentIds: [],
    available: true,
  };
  const snapshot = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...snapshot,
    session: "authenticated",
    browserProfiles: [
      { id: profileId, homeRunnerId: computerId, name: "Cloud" },
      { id: paired, homeRunnerId: macId, name: "Mac" },
    ],
    browserPlacements: [
      { ...placement, runnerId: macId, label: "Mac" },
      { ...placement, runnerId: computerId, label: "Cloud", hosted, hostedIcons: true },
    ],
  });
  const open = vi.fn<HostedBrowserHome["open"]>().mockResolvedValue({ url: door });
  const hint = vi.fn<HostedBrowserHome["hint"]>().mockImplementation(async (input) => ({
    tabs: input.tabs.map((row) => snapshot.tabs.get(TabIdSchema.parse("hbt:cloud:" + row.id))!),
    layout: { revision: 0, items: [] },
    closeTabIds: [],
  }));
  if (viaRpc)
    Object.assign(client.rpc, {
      "browser.hosted.open": async () => ({ ok: true, data: { url: door } }),
      "browser.hosted.hint": async (...args: Parameters<typeof hint>) => ({
        ok: true,
        data: await hint(...args),
      }),
    });
  const workspace = viaRpc
    ? workspaceBrowsers(client)
    : createWorkspaceBrowsers(client, { open, hint });
  const target = TabTargetSchema.parse({ kind: "page", profileId, url });
  const controller = workspace.forTarget(target);
  const browser = controller.hosted!;
  const legacy = vi.spyOn(client, "openTab"),
    activate = vi.spyOn(client, "activateTab");
  cleanup.push(() => {
    workspace.signOut();
    client.dispose();
    expect(legacy).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });
  function mount(which = browser, options: Partial<HostedFrameHost> = {}) {
    const loads: { url: string; receive: (data: unknown) => void; recovered: () => void }[] = [];
    const sent: HostedBrowserCommand[] = [];
    const clear = vi.fn();
    const detach = which.mount({
      keys: [],
      parent: "https://app.example",
      clear,
      load: (url, receive, recovered) => {
        loads.push({ url, receive, recovered });
      },
      post: (message) => {
        expect(HostedBrowserCommandSchema.parse(message)).toEqual(message);
        sent.push(message);
      },
      ...options,
    });
    cleanup.unshift(detach);
    const receive = (message: unknown) => loads.at(-1)!.receive(message);
    async function show(tab: string | null = "one") {
      which.visibility(true, true, tab ? browser.id(tab) : undefined);
      await vi.advanceTimersByTimeAsync(0);
    }
    async function connect(caps?: Record<string, boolean>) {
      await show();
      receive(ready);
      receive(caps ? { t: "connected", v: 1, caps } : connected);
      receive(one);
      await vi.advanceTimersByTimeAsync(0);
    }
    return { sent, loads, receive, show, connect, clear, detach };
  }
  return {
    client,
    open,
    hint,
    workspace,
    controller,
    browser,
    target,
    macId,
    paired,
    profileId,
    mount,
  };
}

it("chooses placement before creation or activation, and keeps a paired Mac native", async () => {
  const { workspace, macId, paired, browser, controller, target, client, mount, open, hint } =
    setup();
  const localTarget = TabTargetSchema.parse({ kind: "page", profileId: paired, url });
  const local = workspace.forTarget(localTarget);
  const launch = vi.fn(() => true);
  const here = {
    platform: "desktop" as const,
    runnerId: macId,
    computerId: macId,
    localProfileIds: new Set([paired]),
  };
  expect(local.openLocal(localTarget, here, launch)).toBe(true);
  expect(controller.openLocal(target, here, launch)).toBeNull();
  expect(launch).toHaveBeenCalledOnce();
  expect(controller.capabilities).toMatchObject({
    guest: false,
    extraProfiles: false,
    extensions: false,
  });
  const opening = controller.openTab(target, { typed: true });
  expect(workspace.launching()).toBe(browser);
  expect(open).not.toHaveBeenCalled();
  const frame = mount();
  await frame.connect();
  expect(open.mock.calls[0]?.[0]).toEqual({ browserId: "cloud", watch: false });
  expect(frame.sent.at(-1)).toEqual({ t: "new-tab", url, typed: true, requestId: "1" });
  expect(hint.mock.calls[0]?.[0].visits).toEqual([]);
  frame.receive({ ...two, requestId: "1" });
  expect(client.getSnapshot().tabs.get(browser.id("two"))?.title).toBe("Second");
  expect((await opening).tabId).toBe(browser.id("two"));
  expect(workspace.launching()).toBeNull();
  expect(workspace.forTab(browser.id("two"))).toBe(controller);
  expect(workspace.forTab(browser.id("a:b"))).toBe(controller);
  expect(JSON.stringify(browser.getSnapshot())).not.toContain("ticket=");
});

it("keeps sheet popups out of the strip and Home while following real child tabs", async () => {
  const { browser, mount, hint, client } = setup();
  const frame = mount();
  await frame.connect();
  if (one?.t !== "tabs") throw new Error("Missing first tab");
  const main = one.tabs[0]!;
  const sheet = { ...main, id: "sheet", popup: true, openerId: main.id };
  const child = { ...main, id: "child", openerId: main.id };
  const follow = vi.fn();
  browser.onEvent((event) => {
    if (event.t === "tabs")
      follow(
        event.active,
        event.tabs.map((t) => t.id),
      );
  });
  hint.mockClear();
  frame.receive({ ...one, tabs: [main, sheet] });
  expect(browser.getSnapshot().tabs).toHaveLength(1);
  expect(client.getSnapshot().tabs.get(browser.id("sheet"))).toBeUndefined();
  frame.receive({ ...one, active: sheet.id, tabs: [main, sheet] });
  expect(follow).toHaveBeenLastCalledWith(main.id, [main.id]);
  frame.receive({
    t: "visit",
    tabId: sheet.id,
    documentId: "doc",
    visitId: "childvisit",
    url,
    title: "Popup",
    typed: false,
  });
  frame.receive(one);
  await vi.advanceTimersByTimeAsync(0);
  expect(hint).not.toHaveBeenCalled();
  frame.receive({ ...one, active: child.id, tabs: [main, sheet, child] });
  await vi.advanceTimersByTimeAsync(0);
  expect(follow).toHaveBeenLastCalledWith(child.id, [main.id, child.id]);
  expect(client.getSnapshot().tabs.get(browser.id("child"))).toBeDefined();
  expect(hint.mock.calls[0]?.[0]).toMatchObject({
    tabs: [{ id: main.id }, { id: child.id, openerId: main.id }],
    closed: [],
    visits: [],
  });
});

it("leaves a refused tab, closes only after the matching absent row and splits mixed close", async () => {
  const { client, browser, workspace, mount, hint } = setup();
  const frame = mount();
  await frame.connect();
  frame.receive(two);
  const id = browser.id("two");
  const rejected = workspace.closeTabs([id]);
  frame.receive({
    ...fixtures.find((e) => e.t === "refused" && e.what === "close-tab"),
    requestId: "1",
  });
  expect((await rejected).failed[0]?.tabId).toBe(id);
  expect(client.getSnapshot().tabs.get(id)).toBeDefined();
  const mac = TabIdSchema.parse("mac");
  const normal = vi.spyOn(client, "closeTabs").mockResolvedValue({ closed: [mac], failed: [] });
  const closing = workspace.closeTabs([id, mac]);
  expect(normal).toHaveBeenCalledExactlyOnceWith([mac]);
  frame.receive(one);
  frame.receive({ ...one, tabId: "two", requestId: "other" });
  expect(client.getSnapshot().tabs.get(id)).toBeDefined();
  frame.receive({
    ...fixtures.find((e) => e.t === "tabs" && e.requestId === "c1"),
    requestId: "2",
  });
  expect((await closing).closed).toEqual([id, mac]);
  expect(client.getSnapshot().tabs.get(id)).toBeUndefined();
  expect(hint.mock.calls.some(([h]) => h.closed.includes("two"))).toBe(true);
});

it("has the Home close a tab that the page no longer has, and keeps it if the Home still finds it", async () => {
  const { client, browser, workspace, mount } = setup();
  const frame = mount();
  await frame.connect();
  const id = browser.id("two");
  const refused = {
    ...fixtures.find((e) => e.t === "refused" && e.what === "close-tab"),
    why: "Unknown tab",
  };
  const home = vi.spyOn(client, "closeTabs").mockResolvedValueOnce({ closed: [id], failed: [] });
  const closing = workspace.closeTabs([id]);
  frame.receive({ ...refused, requestId: "1" });
  expect(await closing).toEqual({ closed: [id], failed: [] });
  expect(home).toHaveBeenCalledExactlyOnceWith([id]);
  for (const answer of [Promise.resolve({ closed: [], failed: [] }), Promise.reject(new Error())]) {
    home.mockReturnValueOnce(answer);
    const again = workspace.closeTabs([id]);
    frame.receive({ ...refused, requestId: String(home.mock.calls.length + 1) });
    expect(await again).toMatchObject({ closed: [], failed: [{ tabId: id }] });
  }
  // A page that is still open keeps its own say.
  home.mockClear();
  const open = workspace.closeTabs([browser.id("one")]);
  frame.receive({ ...refused, tabId: "one", why: "The page was kept open.", requestId: "4" });
  expect((await open).closed).toEqual([]);
  expect(home).not.toHaveBeenCalled();
});

it("takes a shown tab without a page off the list, but never a sleeping or a pinned one", async () => {
  const { client, browser, mount, macId, profileId } = setup();
  await client.load();
  const frame = mount();
  await frame.connect();
  const ids = ["gone", "asleep", "pinned"] as const;
  for (const id of ids)
    await client.registerLocalTab({
      runnerId: macId,
      tabId: browser.id(id),
      profileId,
      title: id,
      url,
      ...(id === "asleep" ? { residency: "sleeping" as const } : {}),
    });
  await client.organizeTabs({ tabIds: [browser.id("pinned")], group: null, pinned: true });
  const home = vi.spyOn(client, "closeTabs").mockRejectedValueOnce(new Error("no answer"));
  for (const id of ["one", "asleep", "pinned"]) browser.select(id);
  expect(home).not.toHaveBeenCalled();
  browser.select("gone");
  // Neither another list nor the focus asks again. Another click does.
  frame.receive(one);
  browser.visibility(true, false, browser.id("gone"));
  await vi.advanceTimersByTimeAsync(0);
  expect(home).toHaveBeenCalledExactlyOnceWith([browser.id("gone")]);
  expect(client.getSnapshot().tabs.get(browser.id("gone"))).toBeDefined();
  browser.select("gone");
  await vi.advanceTimersByTimeAsync(0);
  expect(home).toHaveBeenCalledTimes(2);
  expect(client.getSnapshot().tabs.get(browser.id("gone"))).toBeUndefined();
});

it("asks nothing about a shown tab before the browser has named its tabs", async () => {
  const { client, browser, mount, macId, profileId } = setup();
  await client.load();
  const frame = mount();
  const id = browser.id("gone");
  await client.registerLocalTab({ runnerId: macId, tabId: id, profileId, title: "", url });
  const home = vi.spyOn(client, "closeTabs");
  await frame.show();
  browser.select("gone");
  frame.receive(ready);
  frame.receive(connected);
  expect(home).not.toHaveBeenCalled();
  frame.receive(one);
  await vi.advanceTimersByTimeAsync(0);
  expect(home).toHaveBeenCalledExactlyOnceWith([id]);
  expect(client.getSnapshot().tabs.get(id)).toBeUndefined();
});

async function groupedTabs(kind: "cloud" | "two cloud" | "mixed" | "sleeping") {
  const { client, browser, workspace, mount, hint, macId, profileId } = setup();
  await client.load();
  const frame = mount();
  const tabs = client.getSnapshot().tabs;
  const cloud = browser.id("one");
  const local = [...tabs.rows.values()].find((t) => t.kind === "page" && t.profile)!.tabId;
  const hosted = kind === "two cloud" ? [cloud, browser.id("two")] : [cloud];
  const tabIds = kind === "mixed" ? [cloud, local] : hosted;
  // Back the frame's hints with the mock Home's saved layout. Its single-tab
  // close keeps the empty group for Undo, even if the local overlay hides it.
  for (const tabId of hosted) {
    await client.registerLocalTab({
      runnerId: macId,
      tabId,
      profileId,
      title: "Page",
      url,
      ...(kind === "sleeping" ? { residency: "sleeping" as const } : {}),
    });
  }
  const { groups } = await client.organizeTabs({
    tabIds,
    group: { name: "Reading", color: "blue" },
  });
  const groupId = groups.find((g) => g.tabIds.includes(cloud))!.groupId;
  const group = () =>
    tabs.layout.items.find((item) => item.kind === "group" && item.group.groupId === groupId);
  hint.mockImplementation(({ closed }) =>
    client.syncLocalTabs({
      runnerId: macId,
      tabs: [],
      closedTabIds: closed.map((id) => browser.id(id)),
    }),
  );
  if (kind !== "sleeping") await frame.connect();
  if (kind === "two cloud") frame.receive(two);
  const confirm = () => {
    // The second member may confirm before the first.
    if (kind === "two cloud") frame.receive({ ...one, tabId: "two", requestId: "2" });
    frame.receive({ t: "tabs", tabs: [], active: null, tabId: "one", requestId: "1" });
  };
  return { client, workspace, frame, groupId, group, confirm, tabIds, cloud, local, hint };
}

it.each(["cloud", "two cloud", "mixed"] as const)(
  "removes the saved group after its last tab closes (%s)",
  async (kind) => {
    const { workspace, groupId, group, confirm, tabIds } = await groupedTabs(kind);
    const closing = workspace.closeTabGroup(groupId);
    confirm();
    const result = await closing;
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual({ closed: tabIds, failed: [], groupClosed: true });
    expect(group()).toBeUndefined();
  },
);

it("waits for Home to save the frame receipt before closing a group", async () => {
  const { client, workspace, groupId, group, confirm, hint, local } = await groupedTabs("mixed");
  const saved = Promise.withResolvers<void>();
  const sync = hint.getMockImplementation()!;
  hint.mockImplementationOnce(async (...args) => {
    await saved.promise;
    return sync(...args);
  });
  const finish = vi.spyOn(client, "closeTabGroup");
  const singles = vi.spyOn(client, "closeTabs");
  const closing = workspace.closeTabGroup(groupId);
  confirm();
  await vi.advanceTimersByTimeAsync(0);
  expect(finish).not.toHaveBeenCalled();
  expect(singles).not.toHaveBeenCalled();
  saved.resolve();
  expect((await closing).groupClosed).toBe(true);
  expect(finish).toHaveBeenCalledExactlyOnceWith(groupId, [local]);
  expect(group()).toBeUndefined();
  expect(await workspace.reopenTab(local)).toMatchObject({ tabId: local, groupId: null });
  expect(group()).toBeUndefined();
});

it("keeps a refused cloud group and reports the live member once", async () => {
  const { client, frame, workspace, groupId, group, cloud } = await groupedTabs("cloud");
  // A person's group command cannot take a live guest page.
  const failed = [
    { tabId: cloud, error: { code: "not_found", message: "Still open", next: null } },
  ];
  const finish = vi
    .spyOn(client, "closeTabGroup")
    .mockResolvedValue({ groupClosed: false, closed: [], failed });
  const closing = workspace.closeTabGroup(groupId);
  frame.receive({
    ...fixtures.find((e) => e.t === "refused" && e.what === "close-tab"),
    tabId: "one",
    requestId: "1",
  });
  const result = await closing;
  expect(result.groupClosed).toBe(false);
  expect(result.closed).toEqual([]);
  expect(result.failed).toEqual([
    { tabId: cloud, error: expect.objectContaining({ code: "close-refused" }) },
  ]);
  expect(group()).toMatchObject({ group: { tabIds: [cloud] } });
  expect(finish).toHaveBeenCalledExactlyOnceWith(groupId, [cloud]);
});

it("closes a sleeping cloud group through Home without opening a frame", async () => {
  const { workspace, groupId, group, frame, cloud } = await groupedTabs("sleeping");
  expect(await workspace.closeTabGroup(groupId)).toEqual({
    closed: [cloud],
    failed: [],
    groupClosed: true,
  });
  expect(group()).toBeUndefined();
  expect(frame.loads).toHaveLength(0);
  expect(frame.sent).toHaveLength(0);
});

it("protects a tab that joined during the frame close", async () => {
  const { client, workspace, groupId, group, confirm, cloud, local } = await groupedTabs("cloud");
  const closing = workspace.closeTabGroup(groupId);
  await client.organizeTabs({ tabIds: [local], group: { groupId } });
  // Home refuses a guarded command if the membership no longer matches.
  const dispatch = client.rpc["commands.dispatch"];
  const sent = vi.fn<typeof dispatch>(async (command) => {
    if (command.type === "tab.group.close" && command.tabIds?.length === 0)
      return { ok: false, error: { code: "conflict", message: "Group changed", retryable: false } };
    return dispatch(command);
  });
  Object.assign(client.rpc, { "commands.dispatch": sent });
  confirm();
  expect(await closing).toEqual({ closed: [cloud], failed: [], groupClosed: false });
  expect(sent).toHaveBeenCalledWith(
    expect.objectContaining({ type: "tab.group.close", groupId, tabIds: [] }),
  );
  expect(group()).toMatchObject({ group: { tabIds: [local] } });
});

it("projects a restored tab at its saved position on the very first frame reply", async () => {
  const { client, browser, workspace, mount, paired, macId } = setup();
  const frame = mount();
  await frame.connect();
  const beforeTabId = browser.id("one");
  const tabs = client.getSnapshot().tabs;
  const mac = TabIdSchema.parse("tab_00000000-0000-4000-8000-000000000007");
  client.upsertLocalTab({
    ...tabs.get(beforeTabId)!,
    tabId: mac,
    profile: { profileId: paired, name: "Mac" },
    computer: { computerId: DeviceIdSchema.parse(macId), name: "Mac" },
  });
  vi.spyOn(client, "reopenTab").mockResolvedValue({
    ...tabs.get(beforeTabId)!,
    tabId: browser.id("gone"),
    reopenAt: { beforeTabId: mac, groupId: null },
  });
  const restore = workspace.reopenTab();
  await vi.advanceTimersByTimeAsync(0);
  frame.receive({ ...two, requestId: "1" });
  // Do not flush a Home hint or advance a timer before checking the strip.
  const ids = tabs.layout.items.flatMap((item) => (item.kind === "tab" ? [item.tabId] : []));
  expect(ids.indexOf(browser.id("two"))).toBe(ids.indexOf(mac) - 1);
  expect((await restore).tabId).toBe(browser.id("two"));
});

it("restores through the person frame, reporting the old Home id alongside the new guest id", async () => {
  const { client, browser, workspace, mount, hint } = setup();
  const frame = mount();
  await frame.connect();
  const from = browser.id("gone");
  vi.spyOn(client, "reopenTab").mockResolvedValue({
    ...client.getSnapshot().tabs.get(browser.id("one"))!,
    tabId: from,
  });
  const restore = workspace.reopenTab();
  await vi.advanceTimersByTimeAsync(0);
  expect(frame.sent.at(-1)).toMatchObject({ t: "new-tab", url, requestId: "1" });
  frame.receive({ ...two, requestId: "1" });
  expect((await restore).tabId).toBe(browser.id("two"));
  expect(hint.mock.calls.at(-1)?.[0].reopened).toEqual({ from, id: "two" });
});

it("waits for a sleeping Watch to wake on its original address and ignores late sleep messages", async () => {
  const { open, mount, browser, hint } = setup();
  const watch = browser.watch(browser.id("one"));
  const frame = mount(watch);
  await frame.show();
  frame.receive({ os: "browser", t: "start_failed" });
  frame.receive({ t: "asleep" });
  expect(watch.getSnapshot().phase).toBe("connecting");
  const asleep = { os: "browser", t: "asleep" };
  frame.receive(asleep);
  expect(watch.getSnapshot().phase).toBe("sleeping");
  await vi.advanceTimersByTimeAsync(60000);
  expect(frame.sent).toEqual([]);
  expect(frame.clear).not.toHaveBeenCalled();
  expect(frame.loads).toHaveLength(1);
  frame.receive(ready);
  expect(frame.sent).toEqual([expect.objectContaining({ t: "connect", keys: [], focused: false })]);
  frame.receive(connected);
  frame.receive(one);
  frame.receive({ t: "status", tabId: "one", state: "live" });
  frame.receive(asleep);
  expect(watch.getSnapshot()).toMatchObject({ phase: "live", painted: true });
  expect(open.mock.calls.map(([input]) => input)).toEqual([
    { browserId: "cloud", watch: true, tabId: browser.id("one") },
  ]);
  expect(hint).not.toHaveBeenCalled();
});

it.each(["document", "port"])(
  "keeps a failed launch in place until a manual retry of a %s failure",
  async (carrier) => {
    const { browser, mount, open, workspace, controller, target } = setup();
    const opening = controller.openTab(target);
    const frame = mount();
    await frame.show();
    const early = { os: "browser", t: "start_failed" };
    const connectedFailure = { t: "start_failed" };
    frame.receive(connectedFailure);
    expect(browser.getSnapshot().phase).toBe("connecting");
    if (carrier === "port") {
      frame.receive(ready);
      frame.receive(connected);
      frame.receive(early);
      expect(browser.getSnapshot().phase).toBe("live");
      frame.receive(connectedFailure);
    } else frame.receive(early);
    expect(browser.getSnapshot().phase).toBe("startFailed");
    expect(frame.clear).toHaveBeenCalledOnce();
    frame.receive({ t: "open", reason: "session" });
    browser.visibility(false, false);
    await frame.show();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(open).toHaveBeenCalledOnce();
    expect(browser.creating).toBe(true);
    expect(workspace.launching()).toBe(browser);

    open.mockResolvedValueOnce({ url: door.replace("once", "fresh") });
    browser.frame.retry();
    await frame.connect();
    expect(open).toHaveBeenCalledTimes(2);
    expect(frame.loads.map(({ url }) => new URL(url).searchParams.get("ticket"))).toEqual([
      "once",
      "fresh",
    ]);
    frame.loads[0]!.receive(early);
    expect(frame.sent.filter(({ t }) => t === "new-tab")).toHaveLength(1);
    frame.receive({ ...two, requestId: "1" });
    expect((await opening).tabId).toBe(browser.id("two"));
    expect(workspace.launching()).toBeNull();
  },
);

it("holds the failed tab even after dispatch but never repeats a create with a lost answer", async () => {
  const { browser, mount, workspace, controller, target, open } = setup();
  const lost = expect(controller.openTab(target)).rejects.toThrow("unavailable");
  const frame = mount();
  await frame.connect();
  frame.receive({ t: "start_failed" });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(workspace.launching()).toBe(browser);
  expect(browser.getSnapshot().phase).toBe("startFailed");
  expect(open).toHaveBeenCalledOnce();
  browser.frame.retry();
  await frame.connect();
  await lost;
  expect(frame.sent.filter(({ t }) => t === "new-tab")).toHaveLength(1);
  expect(open).toHaveBeenCalledTimes(2);
});

it("requires a press even after a failed person surface is remounted", async () => {
  const { browser, mount, open } = setup();
  const first = mount();
  await first.show();
  first.receive({ os: "browser", t: "start_failed" });
  first.detach();
  const next = mount();
  await next.show();
  expect(browser.getSnapshot().phase).toBe("startFailed");
  expect(open).toHaveBeenCalledOnce();
  browser.frame.retry();
  await next.connect();
  expect(open).toHaveBeenCalledTimes(2);
});

it("keeps an offline launch cancellable beyond 90 seconds without sending the tab", async () => {
  const { browser, mount, workspace, controller, target } = setup();
  const cancelled = expect(controller.openTab(target)).rejects.toThrow("unavailable");
  const frame = mount();
  await frame.show();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(browser.getSnapshot().phase).toBe("retrying");
  expect(workspace.launching()).toBe(browser);
  browser.cancel();
  await cancelled;
  expect(workspace.launching()).toBeNull();
  await frame.connect();
  expect(frame.sent.some(({ t }) => t === "new-tab")).toBe(false);
});

it("still bounds the wait for a dispatched create with no answer", async () => {
  const { mount, controller, target, workspace } = setup();
  const timeout = expect(controller.openTab(target)).rejects.toThrow("unavailable");
  const frame = mount();
  await frame.connect();
  expect(frame.sent.at(-1)?.t).toBe("new-tab");
  await vi.advanceTimersByTimeAsync(90_000);
  await timeout;
  expect(workspace.launching()).toBeNull();
});

it.each([false, true])(
  "replaces a silent frame after ten visible seconds, preserving watch=%s",
  async (watch) => {
    const { mount, browser, open } = setup();
    const viewer = watch ? browser.watch(browser.id("one")) : browser;
    const frame = mount(viewer);
    open
      .mockResolvedValueOnce({ url: door })
      .mockResolvedValueOnce({ url: door.replace("once", "fresh") });
    await frame.show();
    await vi.advanceTimersByTimeAsync(4000);
    if (!watch) {
      viewer.visibility(false, false);
      await vi.advanceTimersByTimeAsync(30000);
      await frame.show();
    }
    await vi.advanceTimersByTimeAsync(5999);
    expect(open).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(open.mock.calls.map(([input]) => input.watch)).toEqual([watch, watch]);
    expect(frame.loads).toHaveLength(2);
    const fresh = new URL(frame.loads[1]!.url);
    expect(fresh.searchParams.get("ticket")).toBe("fresh");
    expect(fresh.searchParams.get("pin")).toBe(watch ? "1" : null);
    frame.loads[0]!.receive(ready);
    expect(frame.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(30000);
    if (watch) {
      expect(open).toHaveBeenCalledTimes(2);
      expect(viewer.getSnapshot().phase).toBe("offline");
    } else {
      expect(open.mock.calls.length).toBeGreaterThan(2);
      expect(viewer.getSnapshot().phase).toBe("retrying");
    }
  },
);

it("clears the silent-frame deadline on ready and on an explicit request to reopen", async () => {
  const { mount, open } = setup();
  const frame = mount();
  await frame.show();
  await vi.advanceTimersByTimeAsync(9999);
  frame.receive(ready);
  await vi.advanceTimersByTimeAsync(1);
  frame.receive(connected);
  expect(open).toHaveBeenCalledOnce();
  frame.receive({ t: "open", reason: "session" });
  await vi.advanceTimersByTimeAsync(9000);
  frame.receive({ t: "open", reason: "session" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(open).toHaveBeenCalledTimes(3);
  frame.detach();
  await vi.advanceTimersByTimeAsync(10000);
  expect(open).toHaveBeenCalledTimes(3);
});

it("keeps the startup deadline for a person and restores it when a sleeping Watch becomes ready", async () => {
  const { mount, browser, open } = setup();
  const person = mount();
  const watch = mount(browser.watch(browser.id("one")));
  await person.show();
  await watch.show();
  const asleep = { os: "browser", t: "asleep" };
  person.receive(asleep);
  watch.receive(asleep);
  open.mockResolvedValueOnce({ url: door.replace("once", "fresh") });
  await vi.advanceTimersByTimeAsync(20000);
  expect(browser.getSnapshot().phase).toBe("retrying");
  expect(open).toHaveBeenCalledTimes(3);
  expect(watch.loads).toHaveLength(1);
  person.detach();
  watch.receive(ready);
  watch.receive(asleep);
  await vi.advanceTimersByTimeAsync(10000);
  expect(open).toHaveBeenCalledTimes(4);
  expect(open.mock.calls.at(-1)?.[0].watch).toBe(true);
});

it("keeps an asleep watch passive, pinned and independent of the person and catalog", async () => {
  const { open, mount, browser, hint } = setup();
  const watch = browser.watch(browser.id("one"));
  const frame = mount(watch);
  open.mockResolvedValueOnce({ asleep: true });
  await frame.show();
  expect(watch.getSnapshot().phase).toBe("sleeping");
  expect(frame.loads).toHaveLength(0);
  watch.visibility(false, false);
  await vi.advanceTimersByTimeAsync(10000);
  expect(open).toHaveBeenCalledOnce();
  await frame.connect();
  const address = new URL(frame.loads[0]!.url);
  expect(address.searchParams.get("pin")).toBe("1");
  expect(address.searchParams.get("tab")).toBe("one");
  expect(open.mock.calls.map(([input]) => input)).toEqual(
    Array(2).fill({ browserId: "cloud", watch: true, tabId: browser.id("one") }),
  );
  expect(frame.sent[0]).toMatchObject({
    t: "connect",
    visible: true,
    focused: false,
    caps: { presence: false },
  });
  expect(watch.send({ t: "reload" })).toBe(false);
  await expect(watch.create(url)).rejects.toThrow();
  expect(hint).not.toHaveBeenCalled();
  expect(browser.getSnapshot().phase).toBe("idle");
});

it("discards a late one-use address, waits only while shown, and signs out terminally", async () => {
  const { browser, open, mount } = setup();
  const frame = mount();
  const pending = Promise.withResolvers<HostedOpenAnswer>();
  open.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ waiting: "waking" });
  await frame.show();
  await vi.advanceTimersByTimeAsync(60000);
  expect(open.mock.calls[0]?.[1].aborted).toBe(true);
  pending.resolve({ url: door });
  await vi.advanceTimersByTimeAsync(1000);
  expect(frame.loads).toHaveLength(0);
  expect(browser.getSnapshot().phase).toBe("waiting");
  browser.visibility(false, false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(open).toHaveBeenCalledTimes(2);
  await frame.connect();
  expect(frame.loads).toHaveLength(1);
  browser.signOut();
  expect(frame.sent.at(-1)).toEqual({ t: "sign-out" });
  expect(frame.clear).toHaveBeenCalledOnce();
  frame.receive(two);
  browser.visibility(true, true);
  await vi.advanceTimersByTimeAsync(10000);
  expect(open).toHaveBeenCalledTimes(3);
  expect(browser.getSnapshot()).toMatchObject({ phase: "signedOut", tabs: [] });
});

it("keeps asking while a selected tab waits for a host exchange past 90 seconds", async () => {
  const { browser, mount, open } = setup();
  const frame = mount();
  await frame.connect();
  open.mockResolvedValue({ waiting: "opening" });
  frame.receive({ t: "open", reason: "ended", tabId: "one" });
  expect(open).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(168_000);
  const asks = open.mock.calls.length;
  expect(asks).toBe(37); // One original open, then 0, 1, 3, 7, 12, …, 167 seconds.
  expect(browser.getSnapshot().phase).toBe("waiting");
  open.mockResolvedValue({ url: "https://next.example/browser.html?ticket=new" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(open.mock.calls.length).toBeGreaterThan(asks);
  expect(frame.loads).toHaveLength(2);
  expect(new URL(frame.loads[1]!.url).searchParams.get("tab")).toBe("one");
  frame.receive(ready);
  frame.receive(connected);
  frame.receive(one);
  expect(browser.getSnapshot().phase).toBe("live");
});

it.each(["ended", "session", "unreachable"])(
  "reopens after Home restarts during a host exchange (%s)",
  async (reason) => {
    const { browser, open, mount } = setup();
    const frame = mount();
    await frame.connect();
    open
      .mockRejectedValueOnce(
        new HostClientRequestError({
          code: "runner_offline",
          message: "Cloud browser unavailable.",
          status: 503,
        }),
      )
      .mockResolvedValue({ url: "https://next.example/browser.html?ticket=new" });
    frame.receive({ t: "open", reason, tabId: "one" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(frame.loads).toHaveLength(2);
    frame.receive(ready);
    frame.receive(connected);
    frame.receive(one);
    expect(browser.getSnapshot().phase).toBe("live");
  },
);

it.each([60_000, 12 * 60 * 60_000])(
  "waits for the lid to open after %i ms offline and resumes without a press",
  async (sleep) => {
    const { browser, mount, open } = setup();
    const frame = mount();
    await frame.connect();
    open.mockRejectedValue(
      new HostClientRequestError({
        code: "internal",
        reason: "transport-unreachable",
        message: "Offline",
        status: 500,
        retryable: true,
      }),
    );
    frame.receive({ t: "open", reason: "session", tabId: "one" });
    await vi.advanceTimersByTimeAsync(95_000);
    const attempts = open.mock.calls.length;
    expect(attempts).toBeGreaterThan(2);
    expect(attempts).toBeLessThan(25);
    browser.visibility(false, false);
    // The lid is shut. Timers are suspended along with the process.
    vi.setSystemTime(Date.now() + sleep);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(open).toHaveBeenCalledTimes(attempts);
    open.mockResolvedValue({ url: door });
    await frame.connect();
    expect(open).toHaveBeenCalledTimes(attempts + 1);
    expect(browser.inputTab()).toBe("one");
  },
);

it("keeps waiting on the first selection of an existing page while the host is replaced", async () => {
  const { open, mount, browser } = setup();
  const frame = mount();
  open.mockResolvedValue({ waiting: "opening" });
  await frame.show();
  await vi.advanceTimersByTimeAsync(168_000);
  expect(browser.getSnapshot().phase).toBe("waiting");
  open
    .mockRejectedValueOnce(
      new HostClientRequestError({
        code: "runner_offline",
        message: "Cloud browser unavailable.",
        status: 503,
      }),
    )
    .mockResolvedValue({ url: door });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(frame.loads).toHaveLength(1);
});

it("reuses a recovering origin, then replaces an ended session and rejects old messages", async () => {
  const { browser, open, mount } = setup();
  const frame = mount();
  await frame.connect();
  frame.receive({ t: "open", reason: "unreachable", tabId: "one" });
  await vi.advanceTimersByTimeAsync(0);
  expect(frame.loads).toHaveLength(1);
  frame.loads[0]!.recovered();
  await vi.advanceTimersByTimeAsync(5000);
  expect(open).toHaveBeenCalledTimes(2);
  open.mockResolvedValueOnce({ url: "https://next.example/browser.html?ticket=fresh" });
  frame.receive(fixtures[18]);
  await vi.advanceTimersByTimeAsync(0);
  expect(frame.loads).toHaveLength(2);
  expect(new URL(frame.loads[1]!.url).searchParams.get("tab")).toBe("one");
  frame.loads[0]!.receive(two);
  expect(browser.getSnapshot().active).toBe("one");
  frame.receive(ready);
  frame.receive(connected);
  frame.receive(two);
  expect(browser.getSnapshot().active).toBe("two");
});

it("gates individual capabilities, never records visits on attach, and observes background controls", async () => {
  const { hint, mount, browser } = setup();
  const frame = mount();
  await frame.connect({ visits: true });
  const id = browser.id("one");
  expect(browser.document(id)).toBeUndefined();
  expect(browser.getSnapshot().tabs[0]?.zoom).toBeUndefined();
  expect(browser.send({ t: "print" })).toBe(false);
  expect(browser.send({ t: "reload", hard: true })).toBe(false);
  expect(browser.zoom("one")).toBe(false);
  expect(browser.history("one")).toBe(false);
  await browser.reload(id);
  expect(frame.sent.at(-1)).toEqual({ t: "reload", tabId: "one" });
  expect(hint.mock.calls.flatMap(([h]) => h.visits)).toEqual([]);
  frame.receive(fixtures.find((e) => e.t === "visit"));
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.mock.calls.flatMap(([h]) => h.visits)).toMatchObject([
    { typed: true, documentId: "doc1", visitId: "visit1" },
  ]);
});

it("correlates history and zoom and follows site zoom changes in authoritative rows", async () => {
  const { mount, browser } = setup();
  const frame = mount();
  await frame.connect();
  expect(browser.document(browser.id("one"))?.documentId).toBe("doc1");
  browser.history("one");
  browser.zoom("one", 1.25);
  frame.receive({ ...fixtures[8], requestId: "2" });
  expect(browser.getSnapshot().history).toBeUndefined();
  frame.receive({ ...fixtures[8], requestId: "1" });
  frame.receive({ ...fixtures[11], requestId: "2" });
  expect(browser.getSnapshot().history?.tabId).toBe("one");
  expect(browser.getSnapshot().tabs[0]?.zoom).toBe(1.25);
  frame.receive(one);
  expect(browser.getSnapshot().tabs[0]?.zoom).toBe(1);
});

it("keeps a visible desktop's presence on a minute cadence through clock changes", async () => {
  const { mount, browser } = setup();
  const frame = mount(browser, { presence: async () => true });
  await frame.connect();
  const count = () => frame.sent.filter((m) => m.t === "here").length;
  expect(count()).toBe(1);
  vi.setSystemTime(Date.now() - 3_600_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(count()).toBe(2);
  vi.setSystemTime(Date.now() + 7_200_000);
  browser.visibility(true, false);
  await vi.advanceTimersByTimeAsync(1);
  expect(count()).toBe(2);
});

it("sends desktop presence at most once per minute and never while hidden or absent", async () => {
  const { mount, browser } = setup();
  const presence = vi.fn().mockResolvedValue(true);
  const frame = mount(browser, { presence });
  await frame.connect();
  expect(frame.sent[0]).toMatchObject({ caps: { presence: true } });
  const count = () => frame.sent.filter((m) => m.t === "here").length;
  expect(count()).toBe(1);
  browser.visibility(true, false);
  browser.visibility(true, true);
  await vi.advanceTimersByTimeAsync(59999);
  expect(count()).toBe(1);
  presence.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(60001);
  expect(count()).toBe(1);
  const timers = vi.getTimerCount();
  browser.visibility(false, false);
  expect(vi.getTimerCount()).toBeLessThan(timers);
  presence.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(60000);
  expect(count()).toBe(1);
  browser.visibility(true, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(count()).toBe(2);
});

it("does not replay an in-flight create after losing the answer, or trust replies from an old frame", async () => {
  const { browser, mount } = setup();
  const frame = mount();
  await frame.connect();
  const outcome = expect(browser.create(url, true)).rejects.toThrow("unavailable");
  frame.receive({ t: "open", reason: "session", tabId: "one" });
  await outcome;
  await vi.advanceTimersByTimeAsync(0);
  frame.loads[0]!.receive({ ...two, requestId: "1" });
  frame.receive(ready);
  frame.receive(connected);
  frame.receive(one);
  expect(frame.sent.filter((message) => message.t === "new-tab")).toHaveLength(1);
  expect(browser.getSnapshot().active).toBe("one");
});

it("never navigates after hiding during the desktop origin check", async () => {
  const { browser, mount, open } = setup();
  const permit = Promise.withResolvers<() => void>();
  const release = vi.fn();
  const frame = mount(browser, { permit: async () => ({ release: await permit.promise }) });
  await frame.show();
  browser.visibility(false, false);
  permit.resolve(release);
  await vi.advanceTimersByTimeAsync(0);
  expect(release).toHaveBeenCalledOnce();
  expect(frame.loads).toHaveLength(0);
  expect(open).toHaveBeenCalledOnce();
});

it.each([{ closed: true }, { signedOut: true }] as const)(
  "treats Home's terminal answer %o as final",
  async (result) => {
    const { browser, mount, open } = setup();
    open.mockResolvedValueOnce(result);
    const frame = mount();
    await frame.show();
    browser.visibility(false, false);
    browser.visibility(true, true);
    browser.frame.retry();
    await vi.advanceTimersByTimeAsync(90000);
    expect(open).toHaveBeenCalledOnce();
    expect(frame.loads).toHaveLength(0);
    expect(browser.getSnapshot().phase).toBe("closed" in result ? "closed" : "signedOut");
  },
);

it("clears an attached sleeping Watch when its person signs out", async () => {
  const { browser, mount, open, hint } = setup();
  const watch = browser.watch(browser.id("one"));
  const frame = mount(watch);
  await frame.connect();
  expect(watch.getSnapshot().phase).toBe("waking");
  frame.receive(fixtures[5]);
  expect(watch.getSnapshot().painted).toBe(true);
  frame.receive({ t: "status", tabId: "one", state: "sleeping" });
  expect(watch.getSnapshot()).toMatchObject({ phase: "sleeping", painted: true });
  await vi.advanceTimersByTimeAsync(60000);
  expect(open).toHaveBeenCalledOnce();
  expect(hint).not.toHaveBeenCalled();
  browser.signOut();
  expect(frame.sent.at(-1)).toEqual({ t: "sign-out" });
  expect(watch.getSnapshot().tabs).toEqual([]);
});

it("serializes hints and retains visits that arrive while a prior catalog write is pending", async () => {
  const { mount, browser, hint } = setup();
  const blocked = Promise.withResolvers<Awaited<ReturnType<HostedBrowserHome["hint"]>>>();
  hint.mockReturnValueOnce(blocked.promise);
  const frame = mount();
  await frame.connect();
  frame.receive(two);
  frame.receive(fixtures.find((e) => e.t === "visit"));
  frame.receive(fixtures.find((e) => e.t === "visit"));
  await vi.advanceTimersByTimeAsync(0);
  expect(hint).toHaveBeenCalledOnce();
  expect(browser.getSnapshot().active).toBe("two");
  blocked.resolve({ layout: { revision: 0, items: [] }, tabs: [], closeTabIds: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(hint).toHaveBeenCalledTimes(2);
  expect(hint.mock.calls[1]?.[0].visits).toHaveLength(1);
  expect(hint.mock.calls[1]?.[0].tabs.map((t) => t.id)).toEqual(["one", "two"]);
});

it("waits for Home to bind the document and rejects a delayed page read across a same-URL reload", async () => {
  const { client, browser, hint, mount } = setup(true);
  const frame = mount();
  const tabId = browser.id("one");
  expect(browser.contextSession(tabId)).toBeUndefined();
  const sessionId = createBrowserSessionId();
  vi.spyOn(client, "tabViewer").mockReturnValue({
    kind: "page",
    sessionId,
    surfaceId: BrowserSurfaceIdSchema.parse(tabId),
  });
  expect(browser.contextSession(tabId)).toBe(sessionId);
  expect(sessionId).toMatch(/^bsn_/);
  const accepted = Promise.withResolvers<void>();
  const normal = hint.getMockImplementation()!;
  hint.mockImplementationOnce(async (...args) => {
    await accepted.promise;
    return normal(...args);
  });
  await frame.connect();
  const candidate = { sessionId, tabId, documentId: "doc1", url, title: "Example" };
  const pending = Promise.withResolvers<typeof candidate>();
  const read = vi.spyOn(client, "readBrowserContextCandidate").mockReturnValue(pending.promise);
  const target = { sessionId, tabId };
  await expect(readPageCandidate(client, target)).rejects.toThrow("Open this page");
  expect(read).not.toHaveBeenCalled();
  accepted.resolve();
  await vi.advanceTimersByTimeAsync(0);
  const result = readPageCandidate(client, target);
  expect(read).toHaveBeenCalledWith(sessionId, tabId);
  if (one?.t !== "tabs") throw new Error("Missing fixture");
  frame.receive({ ...one, tabs: one.tabs.map((tab) => ({ ...tab, documentId: "doc2" })) });
  pending.resolve(candidate);
  await expect(result).rejects.toThrow("page changed");
  await vi.advanceTimersByTimeAsync(0);
  await expect(readPageCandidate(client, target)).rejects.toThrow("page changed");
  read.mockResolvedValue({ ...candidate, documentId: "doc2" });
  await expect(readPageCandidate(client, target)).resolves.toMatchObject({ documentId: "doc2" });
});

const video = (tabId: string, on = true) => ({ t: "video-playing", tabId, on });

it("holds only for a negotiated, visible video and releases on hide, switch, loss and detach", async () => {
  const { browser, mount } = setup();
  const release = vi.fn();
  const holdScreen = vi.fn(() => release);
  const frame = mount(browser, { holdScreen });
  await frame.connect();
  expect(frame.sent[0]).toMatchObject({
    t: "connect",
    caps: { presence: false, screenAwake: true },
  });
  frame.receive(video("two"));
  expect(holdScreen).not.toHaveBeenCalled();
  frame.receive(video("one"));
  frame.receive(video("one"));
  browser.visibility(true, false);
  frame.receive({ t: "status", state: "sleeping", tabId: "two" });
  expect(holdScreen).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
  browser.select("two");
  expect(release).toHaveBeenCalledOnce();
  // The shell synchronizes the viewer before it publishes its new list.
  frame.receive(video("two"));
  frame.receive(two);
  expect(holdScreen).toHaveBeenCalledTimes(2);
  frame.receive(video("one", false));
  expect(release).toHaveBeenCalledOnce();
  frame.receive(one);
  expect(release).toHaveBeenCalledTimes(2);
  frame.receive(video("one"));
  browser.visibility(false, false);
  frame.receive(video("one"));
  browser.visibility(true, true);
  expect(release).toHaveBeenCalledTimes(3);
  expect(holdScreen).toHaveBeenCalledTimes(3);
  frame.receive(video("one"));
  frame.receive(video("one", false));
  expect(release).toHaveBeenCalledTimes(4);
  frame.receive(video("one"));
  frame.receive({ t: "status", state: "reconnecting", tabId: "one" });
  expect(release).toHaveBeenCalledTimes(5);
  frame.receive({ t: "status", state: "live", tabId: "one" });
  frame.receive(video("one"));
  frame.detach();
  frame.receive(video("one"));
  expect(holdScreen).toHaveBeenCalledTimes(6);
  expect(release).toHaveBeenCalledTimes(6);
  expect(frame.sent.some((c) => c.t === "here")).toBe(false);
});

it("drops video state across loads, a dead renderer and sign-out", async () => {
  const { browser, mount } = setup();
  const release = vi.fn();
  const holdScreen = vi.fn(() => release);
  const frame = mount(browser, { holdScreen });
  await frame.connect();
  frame.receive(video("one"));
  frame.receive({ t: "open", reason: "session" });
  expect(release).toHaveBeenCalledOnce();
  await frame.connect({});
  frame.loads[0]!.receive(video("one"));
  frame.receive(video("one"));
  expect(holdScreen).toHaveBeenCalledOnce();
  browser.frame.retry();
  await frame.connect();
  frame.receive(video("one"));
  browser.frame.retry();
  expect(release).toHaveBeenCalledTimes(2);
  await frame.connect();
  frame.receive(video("one"));
  browser.signOut();
  expect(release).toHaveBeenCalledTimes(3);
});

it("never claims a native hold on the web or a Watch, or accepts one without confirmation", async () => {
  const { browser, mount } = setup();
  const holdScreen = vi.fn(() => vi.fn());
  const web = mount();
  await web.connect();
  expect(web.sent[0]).toMatchObject({ t: "connect" });
  expect(web.sent[0]).not.toHaveProperty("caps.screenAwake");
  web.detach();
  const native = mount(browser, { holdScreen });
  await native.connect({});
  native.receive(video("one"));
  const watch = mount(browser.watch(browser.id("one")), { holdScreen, frontTab: true });
  await watch.connect();
  watch.receive(video("one"));
  expect(watch.sent[0]).not.toHaveProperty("caps.screenAwake");
  expect(watch.sent[0]).not.toHaveProperty("caps.frontTab");
  expect(holdScreen).not.toHaveBeenCalled();
});

it("tracks tab changes while hidden without resuming a stale video", async () => {
  const { browser, mount } = setup();
  const release = vi.fn();
  const holdScreen = vi.fn(() => release);
  const frame = mount(browser, { holdScreen });
  await frame.connect();
  browser.visibility(false, false);
  frame.receive(two);
  frame.receive(video("two"));
  browser.visibility(true, false, browser.id("two"));
  frame.receive(video("one"));
  expect(holdScreen).not.toHaveBeenCalled();
  frame.receive(video("two"));
  expect(holdScreen).toHaveBeenCalledOnce();
  frame.receive({ t: "tabs", active: null, tabs: [] });
  expect(release).toHaveBeenCalledOnce();
});

it("resumes a retained frame only for the submitted create, without replaying the old selection", async () => {
  const { browser, controller, target, mount, workspace, open } = setup();
  const presence = vi.fn(async () => true),
    release = vi.fn(),
    holdScreen = vi.fn(() => release);
  const frame = mount(browser, { presence, holdScreen });
  await frame.connect({ screenAwake: true });
  frame.receive(video("one"));
  browser.visibility(false, true);
  expect(release).toHaveBeenCalledOnce();
  const n = frame.sent.length;
  frame.receive({ t: "status", state: "sleeping", tabId: "one" });
  await vi.advanceTimersByTimeAsync(20 * 60000);
  expect(presence).toHaveBeenCalledOnce();
  expect(holdScreen).toHaveBeenCalledOnce();
  expect(frame.sent).toHaveLength(n);
  const opening = controller.openTab(target, { typed: true });
  expect(workspace.launching()).toBe(browser);
  expect(frame.sent).toHaveLength(n);
  browser.visibility(true, true);
  browser.visibility(true, true);
  expect(frame.sent.slice(n)).toEqual([
    { t: "visibility", visible: true, focused: true },
    { t: "new-tab", requestId: "1", url, typed: true },
  ]);
  frame.receive({ ...two, requestId: "1" });
  expect((await opening).tabId).toBe(browser.id("two"));
  expect(workspace.launching()).toBeNull();
  expect(open).toHaveBeenCalledOnce();
  expect(frame.loads).toHaveLength(1);
});

it.each(["move", "suspension", "closure", "revocation"] as const)(
  "discards a retained session on %s before the next visible admission",
  async (cause) => {
    const { browser, open, mount, workspace } = setup();
    const frame = mount();
    await frame.connect();
    browser.visibility(false, false);
    frame.receive({
      t: "open",
      reason: cause === "revocation" ? "session" : "ended",
      tabId: "one",
    });
    expect(frame.clear).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30000);
    expect(open).toHaveBeenCalledOnce();
    frame.receive(two);
    expect(browser.getSnapshot().active).toBe("one");
    if (cause === "closure") open.mockResolvedValueOnce({ closed: true });
    if (cause === "revocation") open.mockResolvedValueOnce({ signedOut: true });
    if (cause === "suspension") open.mockResolvedValueOnce({ waiting: "waking" });
    if (cause === "move")
      open.mockResolvedValueOnce({ url: "https://moved.example/browser.html?ticket=fresh" });
    await frame.show();
    expect(open).toHaveBeenCalledTimes(2);
    if (cause === "move") {
      expect(frame.loads).toHaveLength(2);
      expect(new URL(frame.loads[1]!.url).hostname).toBe("moved.example");
    } else if (cause === "suspension") {
      expect(browser.getSnapshot().phase).toBe("waiting");
      browser.visibility(false, false);
      await vi.advanceTimersByTimeAsync(5000);
      expect(open).toHaveBeenCalledTimes(2);
      await frame.connect();
      expect(frame.loads).toHaveLength(2);
    } else {
      await expect(browser.create(url)).rejects.toThrow();
      expect(workspace.launching()).toBeNull();
      expect(frame.loads).toHaveLength(1);
      expect(browser.getSnapshot().phase).toBe(cause === "closure" ? "closed" : "signedOut");
    }
  },
);

it("sends a strip reload as soon as a retained frame becomes visible without waiting for a fresh tab list", async () => {
  const { browser, mount, workspace, open } = setup();
  const frame = mount();
  await frame.connect();
  browser.visibility(false, false);
  const reloading = browser.reload(browser.id("one"));
  expect(workspace.launching()).toBe(browser);
  expect(frame.sent.at(-1)).toMatchObject({ t: "visibility", visible: false });
  await frame.show();
  expect(frame.sent.at(-1)).toEqual({ t: "reload", tabId: "one" });
  await reloading;
  expect(workspace.launching()).toBeNull();
  expect(open).toHaveBeenCalledOnce();
});

it("keeps a Watch independent of a hidden person frame and signs out both without waking either", async () => {
  const { browser, mount, open, workspace } = setup();
  const person = mount();
  await person.connect();
  browser.visibility(false, false);
  const watch = browser.watch(browser.id("one"));
  const pinned = mount(watch);
  await pinned.connect();
  expect(open.mock.calls.map(([r]) => r.watch)).toEqual([false, true]);
  expect(browser.frame.visible).toBe(false);
  expect(workspace.launching()).toBeNull();
  workspace.signOut();
  expect(person.clear).toHaveBeenCalledOnce();
  expect(pinned.clear).toHaveBeenCalledOnce();
  await person.show();
  expect(open).toHaveBeenCalledTimes(2);
  expect(browser.send({ t: "reload" })).toBe(false);
});

it("counts a presented picture only for the current visible person tab when supported", async () => {
  const { browser, mount } = setup();
  const frame = mount();
  const onEvent = vi.fn();
  browser.onEvent(onEvent);
  await frame.connect({ presented: true });
  frame.receive({ t: "status", state: "live", tabId: "one" });
  expect(browser.getSnapshot().painted).toBeFalsy();
  onEvent.mockClear();
  frame.receive({ t: "presented", tabId: "two" });
  browser.visibility(false, false);
  frame.receive({ t: "presented", tabId: "one" });
  expect(onEvent).not.toHaveBeenCalled();
  await frame.show();
  frame.receive({ t: "presented", tabId: "one" });
  expect(browser.getSnapshot().painted).toBe(true);
  expect(onEvent).toHaveBeenCalledExactlyOnceWith({ t: "presented", tabId: "one" });
  frame.receive(two);
  expect(browser.getSnapshot().painted).toBe(false);
  frame.receive({ t: "open", reason: "ended" });
  await frame.connect({});
  onEvent.mockClear();
  frame.receive({ t: "presented", tabId: "one" });
  expect(onEvent).not.toHaveBeenCalled();
  frame.receive({ t: "status", state: "live", tabId: "one" });
  expect(browser.getSnapshot().painted).toBe(true);
});

it("leaves an ended hosted pin asleep and replaces its id at the head when the person opens it", async () => {
  const { browser, client, mount, workspace, hint } = setup();
  const frame = mount();
  await frame.connect();
  frame.receive(two);
  await vi.advanceTimersByTimeAsync(0);
  const tabs = client.getSnapshot().tabs;
  const pin = browser.id("two");
  const first = browser.id("one");
  const row = tabs.get(pin)!;
  const layout = {
    revision: tabs.layout.revision + 1,
    items: [
      { kind: "tab" as const, tabId: pin, pinned: true as const },
      { kind: "tab" as const, tabId: first },
    ],
  };
  expect(tabs.replaceCurrent({ layout, complete: true, tabs: [row, tabs.get(first)!] })).toBe(true);
  expect(tabs.strip.pinned).toEqual([pin]);
  frame.receive(one);
  expect(tabs.get(pin)?.state).toBe("asleep");
  expect(tabs.layout.items[0]).toEqual(layout.items[0]);
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.mock.calls.at(-1)?.[0].closed).toEqual(["two"]);
  expect(hint.mock.calls.at(-1)?.[0].personClosed).toBeUndefined();
  vi.spyOn(client, "reopenTab").mockResolvedValue(tabs.get(pin)!);
  const replacement = workspace.reopenTab(pin);
  await vi.advanceTimersByTimeAsync(0);
  const page = browser.getSnapshot().tabs[0]!;
  frame.receive({
    t: "tabs",
    active: "fresh",
    tabs: [page, { ...page, id: "fresh" }],
    requestId: "1",
    tabId: "fresh",
  });
  expect(tabs.layout.items[0]).toEqual({ kind: "tab", tabId: browser.id("fresh"), pinned: true });
  expect(tabs.get(pin)).toBeUndefined();
  expect((await replacement).tabId).toBe(browser.id("fresh"));
});

it("keeps each restore with its own guest row when the frame confirms two at once", async () => {
  const { browser, client, mount, workspace, hint } = setup();
  const frame = mount();
  await frame.connect();
  const row = client.getSnapshot().tabs.get(browser.id("one"))!;
  const guest = browser.getSnapshot().tabs[0]!;
  vi.spyOn(client, "reopenTab")
    .mockResolvedValueOnce({ ...row, tabId: browser.id("old-a") })
    .mockResolvedValueOnce({ ...row, tabId: browser.id("old-b") });
  const restored = Promise.all([workspace.reopenTab(), workspace.reopenTab()]);
  await vi.advanceTimersByTimeAsync(0);
  const tabs = [guest];
  for (const id of ["a", "b"]) {
    tabs.push({ ...guest, id });
    frame.receive({
      t: "tabs",
      active: id,
      tabs: [...tabs],
      tabId: id,
      requestId: String(tabs.length - 1),
    });
  }
  await restored;
  await vi.advanceTimersByTimeAsync(0);
  const batches = hint.mock.calls.map(([batch]) => batch).filter((batch) => batch.reopened);
  expect(batches).toHaveLength(2);
  for (const batch of batches) expect(batch.tabs.map((t) => t.id)).toContain(batch.reopened!.id);
});

it.each([
  { offer: false, accept: false },
  { offer: true, accept: false },
  { offer: true, accept: true },
])(
  "negotiates a front tab only with a following parent and a supporting frame ($offer / $accept)",
  async ({ offer, accept }) => {
    const { browser, mount } = setup();
    const frame = mount(browser, offer ? { frontTab: true } : {});
    await frame.connect(accept ? { frontTab: true } : {});
    expect(frame.sent[0]).toMatchObject({
      t: "connect",
      caps: offer ? { frontTab: true } : { presence: false },
    });
    if (!offer) expect(frame.sent[0]).not.toHaveProperty("caps.frontTab");
    expect(browser.getSnapshot().phase).toBe("live");
    expect(browser.getSnapshot().active).toBe("one");
    const receive = vi.fn();
    browser.onEvent(receive);
    const word = { t: "front-tab", from: "one", id: "two", why: "new-reason" };
    frame.receive(word);
    if (accept) expect(receive).toHaveBeenCalledExactlyOnceWith(word);
    else expect(receive).not.toHaveBeenCalled();
    expect(frame.sent.some((m) => m.t === "select-tab")).toBe(false);
  },
);

it("follows an unfamiliar reason from the selected strip row only while shown", async () => {
  const { browser, mount } = setup();
  const frame = mount(browser, { frontTab: true });
  await frame.connect({ frontTab: true });
  if (one?.t !== "tabs") throw new Error("Missing first tab");
  frame.receive({ ...one, tabs: [...one.tabs, { ...one.tabs[0]!, id: "two" }] });
  const follow = vi.fn();
  const stop = browser.onTabSwitch("one", follow);
  const word = { t: "front-tab", from: "one", id: "two", why: "future" };
  frame.receive(word);
  expect(follow).toHaveBeenCalledExactlyOnceWith(browser.id("two"));
  browser.visibility(false, false);
  frame.receive(word);
  expect(follow).toHaveBeenCalledOnce();
  stop();
});

it("uses the address that was picked, discloses a moved row and refreshes only the list", async () => {
  const { mount, browser } = setup();
  const frame = mount();
  await frame.connect();
  browser.history("one");
  frame.receive({ ...fixtures[8], requestId: "1" });
  const picked = browser.getSnapshot().history!.entries[0]!;
  browser.history("one");
  frame.receive({
    ...fixtures[8],
    requestId: "2",
    entries: [{ url: "https://changed.example/", title: "Changed" }],
  });
  browser.history("one", picked);
  const jump = {
    t: "history",
    tabId: "one",
    requestId: "3",
    index: 0,
    url: "https://example.com/",
  };
  expect(frame.sent.at(-1)).toEqual(jump);
  const error = "The page has moved on. Open the list again.";
  frame.receive({ t: "history", tabId: "other", requestId: "3", error });
  expect(browser.getSnapshot().error).toBeUndefined();
  frame.receive({ t: "history", tabId: "one", requestId: "3", error });
  await vi.advanceTimersByTimeAsync(0);
  expect(browser.getSnapshot().error).toBe(error);
  expect(browser.getSnapshot().history).toBeUndefined();
  expect(frame.sent.slice(-2)).toEqual([jump, { t: "history", tabId: "one", requestId: "4" }]);
  frame.receive({ ...fixtures[8], requestId: "4" });
  expect(browser.getSnapshot().history?.tabId).toBe("one");
  expect(browser.getSnapshot().error).toBe(error);
  expect(frame.sent.filter((m) => m.t === "history" && m.index !== undefined)).toHaveLength(1);
});

it("keeps a failed history read to itself and never loops", async () => {
  const { mount, browser } = setup();
  const frame = mount();
  await frame.connect();
  browser.history("one");
  frame.receive({
    t: "history",
    tabId: "one",
    requestId: "1",
    error: "The page cannot tell you its history.",
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(browser.getSnapshot().error).toBeUndefined();
  expect(frame.sent.filter((m) => m.t === "history")).toHaveLength(1);
});

it("correlates a refused history command even when the frame has already lost its tab", async () => {
  const { mount, browser } = setup();
  const frame = mount();
  await frame.connect();
  browser.history("one", { index: 0, url: "https://example.com/" });
  const refusal = {
    t: "refused",
    what: "history",
    address: "",
    requestId: "1",
    why: "Disconnected",
  };
  frame.receive({ ...refusal, tabId: "other" });
  await vi.advanceTimersByTimeAsync(0);
  expect(browser.getSnapshot().error).toBeUndefined();
  frame.receive(refusal);
  await vi.advanceTimersByTimeAsync(0);
  expect(browser.getSnapshot().error).toBe("Disconnected");
  expect(frame.sent.filter((m) => m.t === "history" && m.index !== undefined)).toHaveLength(1);
});

it("says nothing of a link that is down until the person asks for something", async () => {
  const { mount, browser } = setup();
  const frame = mount();
  await frame.connect();
  const refused = { t: "refused", address: "", tabId: "one", why: "Disconnected" };
  browser.history("one");
  browser.zoom("one");
  frame.receive({ ...refused, what: "history", requestId: "1" });
  frame.receive({ ...refused, what: "zoom", requestId: "2" });
  await vi.advanceTimersByTimeAsync(91000);
  expect(browser.getSnapshot().error).toBeUndefined();
  browser.send({ t: "reload", tabId: "one" });
  frame.receive({ ...refused, what: "reload" });
  expect(browser.getSnapshot().error).toBe("Disconnected");
  browser.send({ t: "reload", tabId: "one" });
  expect(browser.getSnapshot().error).toBeUndefined();
  frame.receive({ ...refused, what: "reload" });
  browser.zoom("one");
  expect(browser.getSnapshot().error).toBe("Disconnected");
  browser.zoom("one", 1.2);
  expect(browser.getSnapshot().error).toBeUndefined();
});

it.each([false, true])(
  "accepts a late first list with no active scene (recovery port fired %s)",
  async (recovered) => {
    const { browser, mount, open } = setup();
    const frame = mount();
    await frame.show();
    const created = browser.create(url);
    void created.catch(() => undefined);
    frame.receive(ready);
    await vi.advanceTimersByTimeAsync(5000);
    frame.receive({ t: "open", reason: "unreachable" });
    await vi.advanceTimersByTimeAsync(1);
    expect(frame.loads).toHaveLength(1);
    if (recovered) frame.loads[0]!.recovered();
    const before = browser.getSnapshot().phase;
    frame.receive(connected);
    frame.receive({ t: "tabs", active: null, tabs: [] });
    await vi.advanceTimersByTimeAsync(11000);
    expect(frame.sent.at(-1)).toMatchObject({ t: "new-tab" });
    expect(before).not.toBe("live");
    expect(browser.getSnapshot().caps.history).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    frame.receive({ ...one, tabId: "one", requestId: "1" });
    expect((await created).tabId).toBe(browser.id("one"));
  },
);

it("sends the last selection even when it matches the list before the first switch", async () => {
  const { browser, mount } = setup();
  const frame = mount();
  await frame.connect();
  if (two?.t !== "tabs") throw new Error("Missing tabs");
  const tabs = two.tabs.map((t) => (t.id === "two" ? { ...t, openerId: "one" } : t));
  frame.receive({ t: "tabs", active: "one", tabs });
  const follow = vi.fn();
  const stop = browser.onTabSwitch("one", follow);
  browser.select("two");
  browser.select("one");
  frame.receive({ t: "tabs", active: "two", tabs });
  expect(follow).not.toHaveBeenCalled();
  expect(frame.sent.filter((m) => m.t === "select-tab")).toEqual([
    { t: "select-tab", tabId: "two" },
    { t: "select-tab", tabId: "one" },
  ]);
  frame.receive({ t: "tabs", active: "one", tabs });
  browser.select("one");
  expect(frame.sent.filter((m) => m.t === "select-tab")).toHaveLength(2);
  frame.receive({ t: "tabs", active: "child", tabs: [...tabs, { ...tabs[1], id: "child" }] });
  expect(follow).toHaveBeenCalledExactlyOnceWith(browser.id("child"));
  stop();
});

it.each([
  [true, false, false],
  [false, true, true],
  [true, true, false],
])(
  "reconciles visibility sent as %s to visible=%s focused=%s before sending work",
  async (initial, visible, focused) => {
    const { browser, mount } = setup();
    const frame = mount();
    await frame.show();
    browser.visibility(initial, initial);
    frame.receive(ready);
    browser.visibility(visible, focused);
    frame.receive(connected);
    frame.receive(one);
    expect(frame.sent[0]).toMatchObject({ t: "connect", visible: initial, focused: initial });
    expect(frame.sent[1]).toEqual({ t: "visibility", visible, focused });
  },
);

it.each(["initial", "asleep", "handshake", "attached"])(
  "disposes a revoked %s Watch without reopening",
  async (stage) => {
    const { browser, mount, open } = setup();
    const watch = browser.watch(browser.id("one"));
    const release = vi.fn();
    const frame = mount(watch, { permit: async () => ({ release }) });
    await frame.show();
    if (stage === "asleep") frame.receive({ os: "browser", t: "asleep" });
    if (stage === "handshake" || stage === "attached") frame.receive(ready);
    if (stage === "attached") {
      frame.receive(connected);
      frame.receive(one);
      watch.visibility(false, false);
      frame.receive({ t: "status", state: "ended", tabId: "one" });
    } else frame.receive({ os: "browser", t: "open", reason: "ended" });
    await frame.show();
    await vi.advanceTimersByTimeAsync(30000);
    expect(watch.getSnapshot()).toMatchObject({ phase: "ended", tabs: [] });
    expect(release).toHaveBeenCalledOnce();
    expect(frame.clear).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
  },
);

it("retires the pre-ready Watch poller on hide and asks only for a pinned Watch on return", async () => {
  const { browser, mount, open } = setup();
  const watch = browser.watch(browser.id("one"));
  const frame = mount(watch);
  await frame.show();
  frame.receive({ os: "browser", t: "asleep" });
  watch.visibility(false, false);
  await vi.advanceTimersByTimeAsync(60000);
  expect(frame.clear).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  await frame.connect();
  frame.loads[0]!.receive({ t: "open", reason: "ended" });
  expect(watch.getSnapshot().phase).toBe("waking");
  expect(open.mock.calls.map(([input]) => input)).toEqual(
    Array(2).fill({ watch: true, browserId: "cloud", tabId: browser.id("one") }),
  );
});

it("accepts terminal port failure between connect and the first list", async () => {
  const { browser, mount, open } = setup();
  const frame = mount();
  await frame.show();
  frame.receive(ready);
  frame.receive({ t: "start_failed" });
  await vi.advanceTimersByTimeAsync(60000);
  expect(browser.getSnapshot().phase).toBe("startFailed");
  expect(frame.clear).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
});

it.each(["unreachable", "startup"])(
  "replaces even the same origin only on a retry press during %s",
  async (reason) => {
    const { browser, mount, open } = setup();
    const frame = mount();
    await frame.connect();
    frame.receive({ t: "open", reason });
    await vi.advanceTimersByTimeAsync(1);
    expect(frame.loads).toHaveLength(1);
    open.mockResolvedValueOnce({ url: door.replace("once", "again") });
    const press = { os: "browser", t: "open", reason: "startup", tabId: "two", userRetry: true };
    frame.receive(press);
    frame.loads[0]!.receive(press);
    frame.loads[0]!.receive(connected);
    frame.loads[0]!.receive(one);
    frame.loads[0]!.receive({ t: "status", state: "live", tabId: "one" });
    frame.loads[0]!.recovered();
    await vi.advanceTimersByTimeAsync(1);
    expect(frame.loads).toHaveLength(2);
    expect(new URL(frame.loads[1]!.url).searchParams.get("tab")).toBe("two");
    await frame.connect();
    await vi.advanceTimersByTimeAsync(30000);
    expect(open).toHaveBeenCalledTimes(3);
    expect(browser.getSnapshot().phase).toBe("live");
  },
);

it("keeps the create receipt alongside an unnamed load failure on another tab", async () => {
  const { browser, mount } = setup();
  const frame = mount();
  await frame.connect();
  const creating = browser.create(url);
  void creating.catch(() => undefined);
  if (two?.t !== "tabs") throw new Error("Missing tabs");
  const tabs = two.tabs.map((t) =>
    t.id === "one" ? { ...t, loadError: { code: -7, name: null } } : t,
  );
  frame.receive({ ...two, requestId: "1", tabs });
  expect(browser.creating).toBe(false);
  expect((await creating).tabId).toBe(browser.id("two"));
  expect(browser.getSnapshot().tabs[0]?.loadError?.code).toBe(-7);
});

it("correlates zoom refusals immediately, including a reply with no remaining tab", async () => {
  const { browser, mount } = setup();
  const frame = mount();
  await frame.connect();
  browser.zoom("one", 1.2);
  const refusal = { t: "refused", what: "zoom", requestId: "1", address: "", why: "Disconnected" };
  frame.receive({ ...refusal, tabId: "other" });
  expect(browser.getSnapshot().error).toBeUndefined();
  frame.receive(refusal);
  expect(browser.getSnapshot().error).toBe("Disconnected");
  await vi.advanceTimersByTimeAsync(91000);
  expect(browser.getSnapshot().error).toBe("Disconnected");
});

it.each([
  "navigate",
  "back",
  "forward",
  "reload",
  "stop",
  "move-tab",
  "select-tab",
  "create-tab",
  "close-tab",
])("shows a %s refusal without treating it as a receipt", async (what) => {
  const { browser, mount } = setup();
  const frame = mount();
  await frame.connect();
  frame.receive({ t: "refused", what, tabId: "one", address: "", why: "Waiting for a dialog." });
  expect(browser.getSnapshot().error).toBe("Waiting for a dialog.");
});

it.each(["active", "hidden", "detached"])(
  "projects the confirmed order on the next usable %s frame and skips sleeping anchors",
  async (mode) => {
    const { browser, mount, workspace, client, open } = setup();
    const frame = mount();
    await frame.connect();
    const base = browser.getSnapshot().tabs[0]!;
    const list = { t: "tabs", active: "one", tabs: [base, { ...base, id: "two" }] };
    frame.receive(list);
    const first = browser.id("one"),
      second = browser.id("two"),
      pin = browser.id("rest");
    const rows = client.getSnapshot().tabs;
    const layout = {
      revision: rows.layout.revision + 1,
      items: [first, pin, second].map((tabId) => ({
        kind: "tab" as const,
        tabId,
        pinned: true as const,
      })),
    };
    rows.replaceCurrent({
      layout,
      complete: true,
      tabs: [
        rows.get(first)!,
        { ...rows.get(first)!, tabId: pin, state: "asleep" },
        rows.get(second)!,
      ],
    });
    vi.spyOn(client, "organizeTabs").mockResolvedValue({ tabs: [], groups: [] });
    if (mode === "hidden") browser.visibility(false, false);
    if (mode === "detached") frame.detach();
    await workspace.organizeTabs({ tabIds: [first], beforeTabId: pin, group: null });
    expect(open).toHaveBeenCalledOnce();
    const showing = mode === "detached" ? mount() : frame;
    if (mode !== "active") {
      expect(frame.sent.some((c) => c.t === "move-tab")).toBe(false);
      await showing.show();
      if (mode === "detached") {
        showing.receive(ready);
        showing.receive(connected);
        showing.receive(list);
      }
    }
    showing.receive(list);
    expect(showing.sent.filter((c) => c.t === "move-tab")).toEqual([
      { t: "move-tab", tabId: "one", before: "two" },
    ]);
  },
);

it("waits for a late Leave before closing a pin, even if the removal preceded the receipt", async () => {
  const { browser, workspace, client, mount, hint } = setup();
  const frame = mount();
  await frame.connect();
  frame.receive(two);
  const rows = client.getSnapshot().tabs;
  const tabId = browser.id("two"),
    first = browser.id("one");
  rows.replaceCurrent({
    complete: true,
    tabs: [rows.get(tabId)!, rows.get(first)!],
    layout: {
      revision: rows.layout.revision + 1,
      items: [
        { kind: "tab", tabId, pinned: true },
        { kind: "tab", tabId: first },
      ],
    },
  });
  const closing = workspace.closeTabs([tabId]);
  frame.receive(one);
  await vi.advanceTimersByTimeAsync(120000);
  frame.receive({ ...one, tabId: "two", requestId: "1" });
  expect((await closing).closed).toEqual([tabId]);
  expect(rows.get(tabId)).toBeUndefined();
  expect(hint.mock.calls.at(-1)?.[0].personClosed).toEqual(["two"]);
});

it("launches hidden browsers in turn for a close across two placements", async () => {
  const { workspace, client, browser, mount } = setup();
  const snapshot = client.getSnapshot();
  const placement = {
    ...browser.placement,
    browserId: "other",
    computerId: createId("runner"),
    profileId: createId("browserProfile"),
  };
  vi.mocked(client.getSnapshot).mockReturnValue({
    ...snapshot,
    browserPlacements: [
      ...snapshot.browserPlacements!,
      { ...snapshot.browserPlacements![1]!, runnerId: placement.computerId, hosted: placement },
    ],
  });
  const other = workspace.forTab("hbt:other:one").hosted!;
  const ids = [browser.id("one"), other.id("one")];
  const both = workspace.closeTabs(ids);
  for (const owner of [browser, other]) {
    expect(workspace.launching() === owner).toBe(true);
    const frame = mount(owner);
    await frame.connect();
    frame.receive({ t: "tabs", tabs: [], active: null, requestId: "1", tabId: "one" });
    await vi.advanceTimersByTimeAsync(0);
  }
  expect((await both).closed).toEqual(ids);
});

it("does not call a failed admission a person's decision to keep a page", async () => {
  const { workspace, browser, mount, open } = setup();
  open.mockResolvedValue({ closed: true });
  const closing = workspace.closeTabs([browser.id("one")]);
  await mount().show();
  expect((await closing).failed[0]?.error.message).toBe("Couldn’t confirm the tab was closed.");
});

it.each(["provisional", "registered", "interrupted"])(
  "matches only a receipt to a moved pin after a split list (%s)",
  async (mode) => {
    const { browser, mount, client, workspace, hint } = setup();
    const frame = mount();
    await frame.connect();
    const rows = client.getSnapshot().tabs;
    const first = browser.id("one"),
      pin = browser.id("old"),
      fresh = browser.id("fresh");
    const saved = { ...rows.get(first)!, state: "asleep" as const, tabId: pin };
    const item = (tabId: typeof pin) => ({ kind: "tab" as const, tabId, pinned: true as const });
    rows.replaceCurrent({
      layout: { revision: rows.layout.revision + 1, items: [item(pin), item(first)] },
      complete: true,
      tabs: [saved, rows.get(first)!],
    });
    vi.spyOn(client, "reopenTab").mockResolvedValue(saved);
    const restoring = workspace.reopenTab(pin);
    void restoring.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const original = browser.getSnapshot().tabs[0]!;
    const list = { t: "tabs", active: "fresh", tabs: [original, { ...original, id: "fresh" }] };
    frame.receive(list);
    expect(rows.get(pin)?.state).toBe("asleep");
    expect(rows.get(fresh)).toBeDefined();
    if (mode === "interrupted") {
      frame.detach();
      await expect(restoring).rejects.toThrow();
      expect(rows.get(pin)?.state).toBe("asleep");
      expect(rows.get(fresh)).toBeDefined();
      expect(hint.mock.calls.some(([h]) => h.reopened)).toBe(false);
      return;
    }
    const confirmed = mode === "registered";
    rows.replaceCurrent({
      layout: {
        revision: rows.layout.revision + 1,
        items: [
          item(first),
          item(pin),
          ...(confirmed ? [{ kind: "tab" as const, tabId: fresh }] : []),
        ],
      },
      complete: true,
      tabs: [saved, rows.get(first)!, ...(confirmed ? [rows.get(fresh)!] : [])],
    });
    const before = rows.strip;
    const published: string[][] = [];
    const stop = rows.subscribeStructure(() => published.push([...rows.strip.pinned]));
    frame.receive({ ...list, tabId: "fresh", requestId: "1" });
    stop();
    expect(published).toEqual([[first, fresh]]);
    expect(tabSuccessor(before, rows.strip, pin)).toBe(fresh);
    expect(rows.strip.pinned).toEqual([first, fresh]);
    expect(rows.strip.ordered).toEqual([first, fresh]);
    expect((await restoring).tabId).toBe(fresh);
    expect(hint.mock.calls.at(-1)?.[0].reopened).toEqual({ from: pin, id: "fresh" });
    rows.replaceCurrent({
      layout: { revision: rows.layout.revision + 1, items: [item(fresh), item(first)] },
      complete: true,
      tabs: [rows.get(fresh)!, rows.get(first)!],
    });
    expect(rows.strip.pinned).toEqual([fresh, first]);
  },
);

it.each([false, true])(
  "ignores background scene status during live use and recovery (native hold %s)",
  async (native) => {
    const { browser, mount, open } = setup();
    const frame = mount(browser, native ? { holdScreen: () => vi.fn() } : {});
    await frame.connect();
    frame.receive(two);
    frame.receive({ t: "status", tabId: "one", state: "capacity" });
    expect(browser.getSnapshot().phase).toBe("live");
    frame.receive({ t: "open", reason: "unreachable" });
    await vi.advanceTimersByTimeAsync(1);
    frame.receive({ t: "status", tabId: "one", state: "live" });
    await vi.advanceTimersByTimeAsync(1100);
    expect(open).toHaveBeenCalledTimes(3);
    frame.receive({ t: "status", tabId: "two", state: "live" });
    expect(browser.getSnapshot().phase).toBe("live");
  },
);

it.each(["older", "previous tab", "error", "timeout"])(
  "ignores a superseded history reply (%s)",
  async (mode) => {
    const { browser, mount } = setup();
    const frame = mount();
    await frame.connect();
    browser.history("one");
    const tabId = mode === "previous tab" ? "two" : "one";
    if (tabId === "two") frame.receive(two);
    browser.history(tabId);
    const entries = [{ title: "Latest", url }];
    frame.receive({ t: "history", requestId: "2", tabId, index: 0, entries });
    if (mode === "error")
      frame.receive({ t: "history", requestId: "1", tabId: "one", error: "Stale" });
    else if (mode !== "timeout") frame.receive({ ...fixtures[8], requestId: "1" });
    await vi.advanceTimersByTimeAsync(91000);
    expect(browser.getSnapshot().history).toMatchObject({ tabId, entries });
    expect(browser.getSnapshot().error).toBeUndefined();
  },
);

it("selects the strip row when the first list arrived under a covered panel", async () => {
  const { browser, mount } = setup();
  const frame = mount();
  await frame.show();
  frame.receive(ready);
  browser.visibility(false, false);
  frame.receive(connected);
  frame.receive(two);
  expect(frame.sent.some((c) => c.t === "select-tab")).toBe(false);
  await frame.show();
  expect(frame.sent.slice(-2)).toEqual([
    { t: "visibility", visible: true, focused: true },
    { t: "select-tab", tabId: "one" },
  ]);
});

it("bounds repeated waits in one visible admission and keeps the unsent page for a press", async () => {
  const { browser, open, mount, workspace, controller, target } = setup();
  open.mockResolvedValue({ waiting: "opening" });
  const opening = controller.openTab(target);
  void opening.catch(() => undefined);
  const frame = mount();
  await frame.show(null);
  await vi.advanceTimersByTimeAsync(89_999);
  expect(browser.getSnapshot().phase).toBe("waiting");
  await vi.advanceTimersByTimeAsync(1);
  expect(browser.getSnapshot().phase).toBe("offline");
  expect(workspace.launching()).toBe(browser);
  const attempts = open.mock.calls.length;
  await vi.advanceTimersByTimeAsync(120_000);
  browser.visibility(false, false);
  await frame.show(null);
  expect(open).toHaveBeenCalledTimes(attempts);
  expect(frame.loads).toHaveLength(0);
  open.mockResolvedValue({ url: door });
  browser.frame.retry();
  await frame.connect();
  expect(open).toHaveBeenCalledTimes(attempts + 1);
  expect(frame.sent.filter(({ t }) => t === "new-tab")).toHaveLength(1);
  frame.receive({ ...two, requestId: "1" });
  expect((await opening).tabId).toBe(browser.id("two"));
});

it("does not give a stalled final wait another minute or accept its late address", async () => {
  const { browser, open, mount } = setup();
  const pending = Promise.withResolvers<HostedOpenAnswer>();
  open.mockResolvedValue({ waiting: "waking" });
  const frame = mount();
  await frame.show(null);
  await vi.advanceTimersByTimeAsync(88_000);
  open.mockReturnValueOnce(pending.promise);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(open.mock.calls.at(-1)?.[1].aborted).toBe(true);
  pending.resolve({ url: door });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(frame.loads).toHaveLength(0);
  expect(browser.getSnapshot().phase).toBe("offline");
});

it.each(["Home error", "invalid admission", "incompatible frame"])(
  "ends an admission on %s without an automatic open, even after remount",
  async (failure) => {
    const { browser, open, mount } = setup();
    const phase = failure === "incompatible frame" ? "updateRequired" : "offline";
    if (failure === "Home error") open.mockRejectedValueOnce(new Error("incompatible response"));
    if (failure === "invalid admission")
      open.mockResolvedValueOnce({ url: "https://app.example/browser.html" });
    const first = mount();
    await first.show();
    if (failure === "incompatible frame") first.receive({ os: "browser", t: "ready", speaks: [2] });
    expect(browser.getSnapshot().phase).toBe(phase);
    first.detach();
    const next = mount();
    await next.show();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(open).toHaveBeenCalledOnce();
    expect(next.loads).toHaveLength(0);
    expect(browser.getSnapshot().phase).toBe(phase);
    browser.frame.retry();
    await next.connect();
    expect(open).toHaveBeenCalledTimes(2);
    expect(browser.getSnapshot().phase).toBe("live");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(browser.getSnapshot().phase).toBe("live");
  },
);

it("lets a sleeping Watch wait past the person deadline using only pinned reads", async () => {
  const { browser, open, mount } = setup();
  const watch = browser.watch(browser.id("one"));
  const frame = mount(watch);
  open.mockResolvedValue({ asleep: true });
  await frame.show();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(watch.getSnapshot().phase).toBe("sleeping");
  expect(open.mock.calls.every(([input]) => input.watch && input.tabId === browser.id("one"))).toBe(
    true,
  );
  expect(frame.loads).toHaveLength(0);
  open.mockResolvedValue({ url: door });
  await vi.advanceTimersByTimeAsync(1000);
  expect(new URL(frame.loads[0]!.url).searchParams.get("pin")).toBe("1");
});

it.each([
  ["runner_offline", undefined, "offline"],
  ["runner_offline", "other", "offline"],
  ["not_found", "incompatible-browser-reply", "offline"],
  ["runner_offline", "incompatible-browser-reply", "updateRequired"],
])("does not repeat a failed Home RPC for %s with %s", async (code, reason, phase) => {
  const { browser, client, mount } = setup(true);
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      error: { code, reason, message: "private detail" },
    })
    .mockResolvedValue({ ok: true, data: { url: door } });
  Object.assign(client.rpc, { "browser.hosted.open": request });
  const frame = mount();
  await frame.show();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(request).toHaveBeenCalledOnce();
  expect(browser.getSnapshot()).toMatchObject({ phase });
  expect(browser.getSnapshot().error).toBeUndefined();
  expect(frame.loads).toHaveLength(0);
  browser.frame.retry();
  await frame.connect();
  expect(request).toHaveBeenCalledTimes(2);
});

it("keeps a late list usable if Home could not answer the advisory probe", async () => {
  const { browser, open, mount } = setup();
  const frame = mount();
  await frame.show();
  frame.receive(ready);
  open.mockRejectedValueOnce(new Error("unavailable"));
  frame.receive({ t: "open", reason: "unreachable" });
  await vi.advanceTimersByTimeAsync(2000);
  expect(open).toHaveBeenCalledTimes(2);
  frame.receive(connected);
  frame.receive(one);
  await vi.advanceTimersByTimeAsync(100_000);
  expect(browser.getSnapshot().phase).toBe("live");
  expect(browser.inputTab()).toBe("one");
  expect(frame.loads).toHaveLength(1);
});

/** The same computer with a second cloud browser, "Work", beside the main one. */
function twoClouds() {
  const f = setup();
  const snapshot = f.client.getSnapshot();
  const [mac, cloud] = snapshot.browserPlacements;
  const work = { ...cloud!.hosted!, browserId: "x-work", profileId: createId("browserProfile") };
  const others = (...hostedOthers: NonNullable<BrowserPlacementSummary["hostedOthers"]>) =>
    vi.mocked(f.client.getSnapshot).mockReturnValue({
      ...snapshot,
      browserProfiles: [
        ...snapshot.browserProfiles,
        { id: work.profileId, homeRunnerId: work.computerId, name: "Work" },
      ],
      browserPlacements: [mac!, { ...cloud!, hostedOthers }],
    });
  others(work);
  const targetOf = (profileId: string) =>
    TabTargetSchema.parse({ kind: "page", profileId, url: "https://example.org/new" });
  return { ...f, work, others, targetOf };
}

it("opens a tab and a profile in the cloud browser they belong to, and a computer in its main one", async () => {
  const { workspace, browser, work, profileId, targetOf } = twoClouds();
  const { hosted } = workspace.forTab("hbt::x-work:one");
  expect(hosted?.placement.browserId).toBe("x-work");
  expect(workspace.forTarget(targetOf(work.profileId)).hosted).toBe(hosted);
  expect(workspace.forTab("hbt:cloud:one").hosted).toBe(browser);
  expect(workspace.forTarget(targetOf(profileId)).hosted).toBe(browser);
  const computer = { kind: "page", computerId: work.computerId, url } as TabTarget;
  expect(workspace.forTarget(computer).hosted).toBe(browser);
  await expect(workspace.forTab("hbt::x-work:one").openTab(targetOf(profileId))).rejects.toThrow(
    "Choose the browser’s profile.",
  );
  // One that is not there is no reason to open another.
  expect(workspace.forTab("hbt::x-gone:one").hosted).toBeUndefined();
});

it("lets a browser wait for its turn instead of refusing it", async () => {
  const { workspace, browser, work, profileId, targetOf, mount } = twoClouds();
  const turns = vi.fn();
  workspace.subscribe(turns);
  const second = workspace.forTab("hbt::x-work:one").hosted!;
  const opening = [profileId, work.profileId].map((id) =>
    workspace.forTarget(targetOf(id)).openTab(targetOf(id)),
  );
  for (const [i, owner] of [browser, second].entries()) {
    expect(workspace.launching()).toBe(owner);
    const frame = mount(owner);
    await frame.connect();
    frame.receive({ ...two, requestId: "1" });
    expect((await opening[i]!).tabId).toBe(owner.id("two"));
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(workspace.launching()).toBeNull();
  expect(turns).toHaveBeenCalledTimes(3);
});

it("does not keep others waiting for a browser that waits for the person", async () => {
  const { workspace, browser, work, profileId, targetOf, mount, open } = twoClouds();
  const second = workspace.forTab("hbt::x-work:one").hosted!;
  open.mockRejectedValueOnce(new Error("offline"));
  const first = workspace.forTarget(targetOf(profileId)).openTab(targetOf(profileId));
  const lost = expect(first).rejects.toThrow("The browser is unavailable.");
  await mount(browser).show();
  // Alone it stays, for the person to try again.
  expect(browser.getSnapshot().phase).toBe("offline");
  expect(workspace.launching()).toBe(browser);
  const next = workspace.forTarget(targetOf(work.profileId)).openTab(targetOf(work.profileId));
  await lost;
  expect(workspace.launching()).toBe(second);
  const frame = mount(second);
  await frame.connect();
  frame.receive({ ...two, requestId: "1" });
  expect((await next).tabId).toBe(second.id("two"));
});

it("asks for room as long as somebody looks, every five seconds, and opens by itself", async () => {
  const { browser, open, mount } = setup();
  open.mockResolvedValue({ waiting: "full" });
  const frame = mount();
  await frame.show();
  expect(browser.getSnapshot().phase).toBe("capacity");
  expect(open).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4_900);
  expect(open).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(open).toHaveBeenCalledTimes(121);
  expect(browser.getSnapshot().phase).toBe("capacity");
  // Nobody looks.
  browser.visibility(false, false);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(open).toHaveBeenCalledTimes(121);
  await frame.show();
  expect(open).toHaveBeenCalledTimes(122);
  expect(browser.getSnapshot().phase).toBe("capacity");
  open.mockResolvedValue({ url: door });
  await vi.advanceTimersByTimeAsync(5_000);
  await frame.connect();
  expect(browser.getSnapshot().phase).toBe("live");
});

it("keeps the ninety second launch budget after there was no room", async () => {
  const { browser, open, mount } = setup();
  open.mockResolvedValue({ waiting: "full" });
  await mount().show(null);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  open.mockResolvedValue({ waiting: "opening" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(browser.getSnapshot().phase).toBe("waiting");
  await vi.advanceTimersByTimeAsync(89_000);
  expect(browser.getSnapshot().phase).toBe("waiting");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(browser.getSnapshot().phase).toBe("offline");
  const asked = open.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(open).toHaveBeenCalledTimes(asked);
});

it("does not keep others waiting for a browser that has no room", async () => {
  const { workspace, browser, work, profileId, targetOf, mount, open } = twoClouds();
  const second = workspace.forTab("hbt::x-work:one").hosted!;
  open.mockResolvedValueOnce({ waiting: "full" });
  const first = workspace.forTarget(targetOf(profileId)).openTab(targetOf(profileId));
  const lost = expect(first).rejects.toThrow(
    "No room for your browser right now. Try again later.",
  );
  await mount(browser).show();
  // Alone it stays and goes on asking.
  expect(browser.getSnapshot().phase).toBe("capacity");
  expect(workspace.launching()).toBe(browser);
  const next = workspace.forTarget(targetOf(work.profileId)).openTab(targetOf(work.profileId));
  await lost;
  expect(workspace.launching()).toBe(second);
  const frame = mount(second);
  await frame.connect();
  frame.receive({ ...two, requestId: "1" });
  expect((await next).tabId).toBe(second.id("two"));
});

it("says why to a hidden page's reload that steps aside for want of room", async () => {
  const { workspace, browser, work, targetOf, mount, open } = twoClouds();
  open.mockResolvedValueOnce({ waiting: "full" });
  const lost = expect(browser.reload(browser.id("one"))).rejects.toThrow(
    "No room for your browser right now. Try again later.",
  );
  await mount(browser).show();
  const next = workspace.forTarget(targetOf(work.profileId)).openTab(targetOf(work.profileId));
  await lost;
  workspace.forTab("hbt::x-work:one").hosted!.cancel();
  await expect(next).rejects.toThrow("unavailable");
});

it("gives up a hidden page's reload when its browser waits for the person", async () => {
  const { workspace, browser, work, targetOf, mount, open } = twoClouds();
  const second = workspace.forTab("hbt::x-work:one").hosted!;
  open.mockRejectedValueOnce(new Error("offline"));
  const lost = expect(browser.reload(browser.id("one"))).rejects.toThrow("unavailable");
  expect(workspace.launching()).toBe(browser);
  await mount(browser).show();
  expect(browser.getSnapshot().phase).toBe("offline");
  // Alone it keeps its turn, and trying again reloads the page.
  expect(workspace.launching()).toBe(browser);
  const next = workspace.forTarget(targetOf(work.profileId)).openTab(targetOf(work.profileId));
  await lost;
  expect(workspace.launching()).toBe(second);
  second.cancel();
  await expect(next).rejects.toThrow("unavailable");
  // The person's Cancel ends one too.
  browser.visibility(false, false);
  const again = expect(browser.reload(browser.id("one"))).rejects.toThrow("unavailable");
  expect(workspace.launching()).toBe(browser);
  browser.cancel();
  await again;
  expect(workspace.launching()).toBeNull();
});

it("needs no turn for the browser on screen", async () => {
  const { workspace, browser, work, profileId, targetOf, mount } = twoClouds();
  const frame = mount(browser);
  await frame.connect();
  const waiting = workspace.forTarget(targetOf(work.profileId)).openTab(targetOf(work.profileId));
  const second = workspace.forTab("hbt::x-work:one").hosted!;
  expect(workspace.launching()).toBe(second);
  const here = workspace.forTarget(targetOf(profileId)).openTab(targetOf(profileId));
  frame.receive({ ...two, requestId: "1" });
  expect((await here).tabId).toBe(browser.id("two"));
  expect(workspace.launching()).toBe(second);
  second.cancel();
  await expect(waiting).rejects.toThrow("unavailable");
});

it("starts a browser afresh that had closed for good and is there again", async () => {
  const { workspace, others, work, mount, open } = twoClouds();
  const forWork = () => workspace.forTab("hbt::x-work:one").hosted!;
  const before = forWork();
  open.mockResolvedValueOnce({ closed: true });
  await mount(before).show();
  expect(before.getSnapshot().phase).toBe("closed");
  // Closed is final as long as nobody said anything else.
  expect(forWork()).toBe(before);
  others({ ...work, missing: "unlisted" });
  expect(forWork()).toBe(before);
  others(work);
  const after = forWork();
  expect(after).not.toBe(before);
  expect(forWork()).toBe(after);
  await mount(after).connect();
  expect(after.getSnapshot().phase).toBe("live");
  // One that never closed keeps its pages.
  others({ ...work, missing: "unlisted" });
  forWork();
  others(work);
  expect(forWork()).toBe(after);
});

it("sends an icon event once, shares the image across tabs and forgets it on a site change", async () => {
  const { mount, hint, browser } = setup();
  const frame = mount();
  await frame.connect();
  hint.mockClear();
  const icon = fixtures[4]!;
  if (icon.t !== "tab-icon" || one?.t !== "tabs") throw new Error("missing fixtures");
  frame.receive(icon);
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.mock.calls.at(-1)?.[0].icons).toEqual([
    { favicon: icon.icon, tabs: [{ id: "one", previous: null }] },
  ]);
  hint.mockClear();
  const first = { ...one.tabs[0]!, title: "Retitled", icon: icon.icon };
  frame.receive({ ...one, tabs: [first] });
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.mock.calls.at(-1)?.[0].icons).toBeUndefined();
  const moved = {
    ...first,
    url: "https://next.test/",
    committedUrl: "https://next.test/",
    documentId: "next",
  };
  frame.receive({ ...one, tabs: [moved] });
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.mock.calls.at(-1)?.[0].tabs[0]?.previousDocumentId).toBe(first.documentId);
  expect(browser.getSnapshot().tabs[0]?.icon).toBe("");
  frame.receive({ ...one, tabs: [moved] });
  await vi.advanceTimersByTimeAsync(0);
  expect(browser.getSnapshot().tabs[0]?.icon).toBe("");
  hint.mockClear();
  frame.receive({
    ...one,
    tabs: [
      { ...moved, icon: "" },
      { ...first, id: "two" },
      { ...first, id: "three" },
    ],
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.mock.calls.at(-1)?.[0].icons?.filter((group) => group.favicon)).toEqual([
    {
      favicon: icon.icon,
      tabs: [
        { id: "two", previous: null },
        { id: "three", previous: null },
      ],
    },
  ]);
  frame.receive({ t: "tab-icon", id: "two", icon: "https://images.test/favicon.ico" });
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.mock.calls.at(-1)?.[0].icons).toEqual([
    { favicon: null, tabs: [{ id: "two", previous: null }] },
  ]);
});

it("batches a large strip of different icons, and never sends the extension to an older Home", async () => {
  const { mount, hint, client } = setup();
  const frame = mount();
  await frame.connect();
  hint.mockClear();
  if (one?.t !== "tabs") throw new Error("missing fixture");
  const tabs = Array.from({ length: 60 }, (_, index) => ({
    ...one.tabs[0]!,
    id: String(index),
    icon: "data:image/png;base64," + btoa("\x89PNG\r\n\x1a\n" + String(index) + "x".repeat(16000)),
  }));
  frame.receive({ ...one, active: "0", tabs });
  await vi.advanceTimersByTimeAsync(0);
  expect(hint.mock.calls.flatMap(([h]) => h.icons ?? [])).toHaveLength(tabs.length);
  for (const [h] of hint.mock.calls) expect(JSON.stringify(h).length).toBeLessThan(1024 * 1024);
  hint.mockClear();
  const snapshot = client.getSnapshot();
  vi.mocked(client.getSnapshot).mockReturnValue({
    ...snapshot,
    browserPlacements: snapshot.browserPlacements.map((p) => ({ ...p, hostedIcons: undefined })),
  });
  frame.receive({
    ...one,
    active: "0",
    tabs: tabs.map((t) => ({ ...t, title: "changed", icon: "" })),
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(hint).toHaveBeenCalled();
  expect(hint.mock.calls.at(-1)?.[0]).not.toHaveProperty("icons");
});

it("follows HostClient network lifecycle: pauses retries offline and asks at once when network returns", async () => {
  let onNet: ((state: "online" | "offline") => void) | undefined;
  let currentNetwork: "online" | "offline" = "online";
  const client = new MockHostClient({
    latencyMs: 0,
    lifecycle: {
      getSnapshot: () => ({ network: currentNetwork, visibility: "foreground" }),
      onBackground: () => () => undefined,
      onForeground: () => () => undefined,
      onNetworkChange: (listener) => {
        onNet = (next) => {
          currentNetwork = next;
          listener(next, "changed");
        };
        return () => undefined;
      },
    },
  });
  const profileId = createId("browserProfile");
  const computerId = createId("runner");
  const snapshot = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => ({
    ...snapshot,
    network: currentNetwork,
    session: "authenticated",
    browserProfiles: [{ id: profileId, homeRunnerId: computerId, name: "Cloud" }],
    browserPlacements: [
      {
        kind: "runner",
        runnerId: computerId,
        label: "Cloud",
        runtimeId: null,
        available: true,
        environmentIds: [],
        hosted: { browserId: "cloud", computerId, profileId },
      },
    ],
  }));
  const open = vi.fn<HostedBrowserHome["open"]>().mockResolvedValue({ url: door });
  const workspace = createWorkspaceBrowsers(client, { open, hint: vi.fn() });
  const browser = workspace.forTab(TabIdSchema.parse("hbt:cloud:one")).hosted!;
  const loads: { receive: (message: unknown) => void }[] = [];
  const detach = browser.mount({
    keys: [],
    parent: "https://app.example",
    clear: vi.fn(),
    post: vi.fn(),
    load: (_url, receive) => {
      loads.push({ receive });
    },
  });
  cleanup.push(() => {
    detach();
    workspace.signOut();
    client.dispose();
  });
  const random = vi.spyOn(Math, "random").mockReturnValue(1);
  try {
    browser.visibility(true, true, browser.id("one"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(browser.getSnapshot().phase).toBe("retrying");
    expect(open).toHaveBeenCalledTimes(2);

    onNet?.("offline");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(open).toHaveBeenCalledTimes(2);

    onNet?.("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(3);
    loads.at(-1)!.receive(ready);
    loads.at(-1)!.receive(connected);
    loads.at(-1)!.receive(one);
    expect(browser.getSnapshot().phase).toBe("live");
  } finally {
    random.mockRestore();
  }
});

it("clears stale offline state when HostedBrowser unmounts offline and remounts online", async () => {
  let onNet: ((state: "online" | "offline") => void) | undefined;
  let currentNetwork: "online" | "offline" = "online";
  const client = new MockHostClient({
    latencyMs: 0,
    lifecycle: {
      getSnapshot: () => ({ network: currentNetwork, visibility: "foreground" }),
      onBackground: () => () => undefined,
      onForeground: () => () => undefined,
      onNetworkChange: (listener) => {
        onNet = (next) => {
          currentNetwork = next;
          listener(next, "changed");
        };
        return () => {
          onNet = undefined;
        };
      },
    },
  });
  const profileId = createId("browserProfile");
  const computerId = createId("runner");
  const snapshot = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockImplementation(() => ({
    ...snapshot,
    network: currentNetwork,
    session: "authenticated",
    browserProfiles: [{ id: profileId, homeRunnerId: computerId, name: "Cloud" }],
    browserPlacements: [
      {
        kind: "runner",
        runnerId: computerId,
        label: "Cloud",
        runtimeId: null,
        available: true,
        environmentIds: [],
        hosted: { browserId: "cloud", computerId, profileId },
      },
    ],
  }));
  const open = vi.fn<HostedBrowserHome["open"]>().mockResolvedValue({ url: door });
  const workspace = createWorkspaceBrowsers(client, { open, hint: vi.fn() });
  const browser = workspace.forTab(TabIdSchema.parse("hbt:cloud:one")).hosted!;
  const loads: { receive: (message: unknown) => void }[] = [];
  const mountOnce = () =>
    browser.mount({
      keys: [],
      parent: "https://app.example",
      clear: vi.fn(),
      post: vi.fn(),
      load: (_url, receive) => {
        loads.push({ receive });
      },
    });
  let detach = mountOnce();
  cleanup.push(() => {
    detach();
    workspace.signOut();
    client.dispose();
  });
  const random = vi.spyOn(Math, "random").mockReturnValue(1);
  try {
    browser.visibility(true, true, browser.id("one"));
    await vi.advanceTimersByTimeAsync(0);
    // Device goes offline while mounted, then the view unmounts.
    onNet?.("offline");
    detach();

    // Network returns while unmounted (no listener receives the transition).
    currentNetwork = "online";

    // View remounts online: startup slow retries must NOT stay stuck paused offline.
    detach = mountOnce();
    browser.visibility(true, true, browser.id("one"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(browser.getSnapshot().phase).toBe("retrying");
    const asksBeforeRetry = open.mock.calls.length;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(open).toHaveBeenCalledTimes(asksBeforeRetry + 1);
    loads.at(-1)!.receive(ready);
    loads.at(-1)!.receive(connected);
    loads.at(-1)!.receive(one);
    expect(browser.getSnapshot().phase).toBe("live");
  } finally {
    random.mockRestore();
  }
});
