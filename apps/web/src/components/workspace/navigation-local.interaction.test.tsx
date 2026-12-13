// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MockHostClient } from "@opensteer/client/mock";
import { usePlace, usePlaceAgents } from "@opensteer/client/react";
import { expect, it, vi } from "vitest";
import {
  BrowserSessionIdSchema,
  createLocalTabId,
  TabTargetSchema,
  type TabId,
} from "@opensteer/core";
import {
  DesktopBrowserPresentationIdSchema,
  type DesktopPersonalTabCommand,
  type DesktopBrowserPresentationEvent,
  type DesktopBrowserPresentationBridge,
} from "@opensteer/protocol/desktop";
import { TabSyncLocalInputSchema } from "@opensteer/protocol/tabs";
import { beginLocalPage, localOpening, reconcileClose } from "./navigation.js";
import {
  client,
  element,
  goTo,
  mount,
  pageTab,
  tabSearch,
  until,
} from "./workspace.interaction.test-support.js";

function nativeBridge() {
  const sessionId = BrowserSessionIdSchema.parse(`bsn_${crypto.randomUUID()}`);
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());
  const listeners = new Set<(event: DesktopBrowserPresentationEvent) => void>();
  const bridge = {
    isLocal: vi.fn(async () => true),
    update: vi.fn<DesktopBrowserPresentationBridge["update"]>(async () => ({
      revision: 0,
      sessionId,
    })),
    present: vi.fn<DesktopBrowserPresentationBridge["present"]>(async () => ({
      revision: 0,
      presentationId,
    })),
    onEvent: (listener: (event: DesktopBrowserPresentationEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    release: vi.fn(async () => undefined),
    acquireOverlay: vi.fn(async () => undefined),
    releaseOverlay: vi.fn(async () => undefined),
    focusPage: vi.fn(async () => undefined),
  };
  return { sessionId, listeners, bridge };
}

it.each(["profile", "guest"])(
  "presents a new local %s while offline, then registers the same tab without remounting",
  async (identity) => {
    localStorage.setItem("opensteer.sidebar-collapsed", "true");
    await mount("/");
    const { sessionId, listeners, bridge } = nativeBridge();
    vi.stubGlobal("opensteerDesktop", {
      browserPresentation: bridge,
      setBadgeCount: async () => undefined,
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, 600),
    );
    const snapshot = client.getSnapshot();
    const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId)!;
    const machine = snapshot.machines.find((entry) => entry.selfRunnerId === profile.homeRunnerId)!;
    const url = "https://instant.test/";
    const target = TabTargetSchema.parse(
      identity === "guest"
        ? { kind: "page", guest: true, computerId: machine.id, url }
        : { kind: "page", profileId: profile.id, url },
    );
    const get = vi
      .spyOn(client, "getSnapshot")
      .mockReturnValue({ ...snapshot, connection: "offline" });
    const subscribe = vi.spyOn(client, "subscribe");
    const register = vi.spyOn(client, "registerLocalTab");
    const activate = vi.spyOn(client, "activateTab");
    const open = vi.spyOn(client, "openTab");
    const sync = vi.spyOn(client, "syncLocalTabs");
    expect(beginLocalPage(client, target, "elsewhere")).toBeNull();
    expect(bridge.update).not.toHaveBeenCalled();
    let tabId!: TabId;
    await act(async () => {
      tabId = beginLocalPage(client, target, machine.id)!;
      expect(bridge.update).toHaveBeenCalledExactlyOnceWith({
        localPage: {
          type: "open",
          deploymentId: snapshot.deploymentId,
          runnerId: profile.homeRunnerId,
          tabId,
          profileId: identity === "guest" ? null : profile.id,
          url,
        },
      });
      await goTo!(`/?panel=browser&tab=${tabId}`);
    });
    await until("Local page was not presented", () =>
      expect(bridge.present).toHaveBeenCalledOnce(),
    );
    expect(bridge.present.mock.calls[0]![0]).toMatchObject({ sessionId, surfaceId: tabId });
    const moved = "https://instant.test/next";
    await act(async () => {
      for (const receive of listeners)
        receive({
          type: "local-tab",
          tabId,
          sessionId,
          title: "Next",
          url: moved,
          loading: false,
          pendingUrl: null,
          progress: null,
          navigationError: null,
        });
    });
    expect(snapshot.tabs.get(tabId)).toMatchObject({
      url: moved,
      title: "Next",
      residency: "live",
      loading: false,
    });
    expect(register).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    await act(async () => {
      get.mockRestore();
      for (const [notify] of subscribe.mock.calls.slice()) notify();
    });
    await until("The local tab never registered", () => expect(sync).toHaveBeenCalledOnce());
    expect(register).not.toHaveBeenCalled();
    expect(sync.mock.calls[0]![0]).toMatchObject({ tabs: [{ tabId, url: moved }] });
    expect(bridge.present).toHaveBeenCalledOnce();
    expect(bridge.release).not.toHaveBeenCalled();
    const close = element<HTMLButtonElement>(
      `.tab-strip__tab[data-place-key="${tabId}"] .tab-strip__close`,
    );
    bridge.update.mockResolvedValueOnce({ revision: 0, closed: false });
    await act(async () => close.click());
    expect(snapshot.tabs.get(tabId)).toBeDefined();
    bridge.update.mockResolvedValueOnce({ revision: 0, closed: true });
    await act(async () => close.click());
    expect(snapshot.tabs.get(tabId)).toBeUndefined();
    expect(sync).toHaveBeenCalledWith({
      runnerId: profile.homeRunnerId,
      tabs: [],
      closedTabIds: [tabId],
    });
  },
);

it.each(["guest", "profile"])(
  "projects %s popups offline, follows only foreground tabs and syncs their live IDs",
  async (kind) => {
    await mount("/");
    const { bridge, listeners } = nativeBridge();
    vi.stubGlobal("opensteerDesktop", {
      browserPresentation: bridge,
      setBadgeCount: async () => {},
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, 600),
    );
    const snapshot = client.getSnapshot();
    const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId)!;
    const machine = snapshot.machines.find((entry) => entry.selfRunnerId === profile.homeRunnerId)!;
    const get = vi
      .spyOn(client, "getSnapshot")
      .mockReturnValue({ ...snapshot, connection: "offline" });
    const subscribe = vi.spyOn(client, "subscribe");
    const sync = vi.spyOn(client, "syncLocalTabs");
    const target = TabTargetSchema.parse({
      kind: "page",
      ...(kind === "guest" ? { guest: true, computerId: machine.id } : { profileId: profile.id }),
      url: "https://opener.test/",
    });
    let openerTabId!: TabId;
    await act(async () => {
      openerTabId = beginLocalPage(client, target, machine.id)!;
      await goTo!("/?panel=browser&tab=" + openerTabId);
    });
    await until("Missing opener", () => expect(bridge.present).toHaveBeenCalledOnce());
    const popup = async (background: boolean) => {
      const tabId = createLocalTabId();
      const sessionId = BrowserSessionIdSchema.parse("bsn_" + crypto.randomUUID());
      await act(async () => {
        for (const receive of listeners)
          receive({
            type: "local-tab",
            background,
            openerTabId,
            tabId,
            sessionId,
            url: "https://child.test/",
            title: "Child",
            pendingUrl: null,
            loading: false,
            navigationError: null,
          });
        expect(localOpening(client, tabId)?.sessionId).toBe(sessionId);
        expect(snapshot.tabs.get(tabId)).toMatchObject({
          profile: snapshot.tabs.get(openerTabId)!.profile,
          title: "Child",
          residency: "live",
        });
        expect(snapshot.tabs.strip.ordered.indexOf(tabId)).toBe(
          snapshot.tabs.strip.ordered.indexOf(openerTabId) + 1,
        );
      });
      return { tabId, sessionId };
    };
    const behind = await popup(true);
    expect(bridge.present).toHaveBeenCalledOnce();
    const front = await popup(false);
    await until("The foreground popup did not get the stage", () =>
      expect(bridge.present.mock.calls.at(-1)?.[0]).toMatchObject({
        surfaceId: front.tabId,
        sessionId: front.sessionId,
      }),
    );
    expect(
      bridge.update.mock.calls.filter(
        ([request]) => "localPage" in request && request.localPage.type === "open",
      ),
    ).toHaveLength(1);
    expect(sync).not.toHaveBeenCalled();
    await act(async () => {
      get.mockRestore();
      for (const [notify] of subscribe.mock.calls.slice()) notify();
    });
    await until("Missing popup sync", () => expect(sync).toHaveBeenCalledOnce());
    const sent = TabSyncLocalInputSchema.parse(sync.mock.calls[0]![0]);
    for (const { tabId } of [front, behind])
      expect(sent.tabs.find((row) => row.tabId === tabId)).toMatchObject({
        openerTabId,
        url: "https://child.test/",
      });
    await act(async () => {
      for (const receive of listeners) receive({ type: "local-tab-ended", ...behind });
    });
    expect(snapshot.tabs.get(behind.tabId)).toBeUndefined();
    expect(snapshot.tabs.get(front.tabId)).toBeDefined();
  },
);

it("opens a blank Guest on the connected computer and honors Stay and Leave on Cmd+W", async () => {
  const { bridge, sessionId } = nativeBridge();
  const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
  const runnerId = "rnr_88888888-8888-4888-8888-888888888888";
  type Shell = NonNullable<NonNullable<Parameters<typeof mount>[1]>["shell"]>;
  let command: ((event: DesktopPersonalTabCommand) => void) | undefined;
  const desktopBridge = {
    browserPresentation: bridge,
    setBadgeCount: async () => undefined,
    getLocalVisibility: async () => true,
    onLocalVisibilityChanged: () => () => {},
    getLocalExecutionStatus: async () => ({
      available: true,
      computerName: "Studio Mac",
      deploymentId,
      platform: "macos",
      runner: {
        detail: "Running.",
        enrolled: true,
        environmentId: null,
        runnerId,
        state: "running",
      },
      schemaVersion: 5,
    }),
    onLocalExecutionStatusChanged: () => () => {},
    onPersonalTabCommand: (receive: typeof command) => {
      command = receive;
      return () => {
        command = undefined;
      };
    },
  } as unknown as NonNullable<Shell["desktopBridge"]>;
  vi.stubGlobal("opensteerDesktop", desktopBridge);
  const desktopDeployment = {
    access: "owner",
    activeOrigin: "https://mac-mini.example",
    canonicalOrigin: "https://mac-mini.example",
    id: deploymentId,
    kind: "personal",
    lastUsedAt: null,
    name: "Mac mini",
    onThisComputer: false,
    routes: [],
  } as unknown as NonNullable<Shell["desktopDeployment"]>;
  await mount("/", { shell: { desktopBridge, desktopDeployment } });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 600),
  );
  await until("Missing native tab shortcuts", () => expect(command).toBeDefined());
  const snapshot = client.getSnapshot();
  const register = vi.spyOn(client, "registerLocalTab");
  const open = vi.spyOn(client, "openTab");
  const sync = vi.spyOn(client, "syncLocalTabs");
  const get = vi
    .spyOn(client, "getSnapshot")
    .mockReturnValue({ ...snapshot, connection: "offline" });
  await act(async () => command!({ type: "new-tab" }));
  await until("No local blank tab", () =>
    expect(bridge.update).toHaveBeenCalledWith({
      localPage: {
        type: "open",
        tabId: expect.any(String),
        url: "about:blank",
        deploymentId,
        runnerId,
        profileId: null,
      },
    }),
  );
  await until("No blank page presentation", () => expect(bridge.present).toHaveBeenCalledOnce());
  const tabId = bridge.present.mock.calls[0]![0].surfaceId;
  expect(snapshot.tabs.get(tabId)).toBeDefined();
  expect(open).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
  bridge.update.mockResolvedValueOnce({ revision: 0, closed: false });
  await act(async () => command!({ type: "close-tab" }));
  expect(bridge.update).toHaveBeenLastCalledWith({
    localPage: { type: "requestClose", tabId, sessionId },
  });
  expect(snapshot.tabs.get(tabId)).toBeDefined();
  bridge.update.mockResolvedValueOnce({ revision: 0, closed: true });
  await act(async () => command!({ type: "close-tab" }));
  expect(snapshot.tabs.get(tabId)).toBeUndefined();
  expect(sync).not.toHaveBeenCalled();
  get.mockRestore();
});

it("never resurrects Guest when Leave wins a race with the Host registration reply", async () => {
  localStorage.setItem("opensteer.sidebar-collapsed", "true");
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  const { bridge, sessionId } = nativeBridge();
  vi.stubGlobal("opensteerDesktop", { browserPresentation: bridge, setBadgeCount: async () => {} });
  const snapshot = client.getSnapshot();
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId)!;
  const target = TabTargetSchema.parse({
    kind: "page",
    guest: true,
    computerId: machine.id,
    url: "https://guest.test/",
  });
  const respond = Promise.withResolvers<void>();
  const register = client.registerLocalTab;
  const pending = vi.spyOn(client, "registerLocalTab").mockImplementationOnce(async (input) => {
    await respond.promise;
    return register(input);
  });
  const sync = vi.spyOn(client, "syncLocalTabs");
  let id!: TabId;
  await act(async () => {
    id = beginLocalPage(client, target, machine.id)!;
    await localOpening(client, id)!.ready;
  });
  expect(pending).toHaveBeenCalledOnce();
  expect(sync).not.toHaveBeenCalled();
  const row = element(`.tab-strip__tab[data-place-key="${id}"]`);
  bridge.update.mockResolvedValueOnce({ revision: 0, closed: true });
  await act(async () => {
    row.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
  });
  expect(bridge.update).toHaveBeenLastCalledWith({
    localPage: { type: "requestClose", tabId: id, sessionId },
  });
  expect(snapshot.tabs.get(id)).toBeUndefined();
  expect(sync).not.toHaveBeenCalled();
  await act(async () => respond.resolve());
  await until("Missing ordered Guest close", () =>
    expect(sync).toHaveBeenCalledExactlyOnceWith({
      runnerId: machine.selfRunnerId,
      tabs: [],
      closedTabIds: [id],
    }),
  );
  expect(snapshot.tabs.get(id)).toBeUndefined();
});

it("routes background events through one listener and discards only the tab closed remotely", async () => {
  await mount("/");
  const { bridge, listeners } = nativeBridge();
  vi.stubGlobal("opensteerDesktop", { browserPresentation: bridge, setBadgeCount: async () => {} });
  const snapshot = client.getSnapshot();
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId)!;
  const get = vi
    .spyOn(client, "getSnapshot")
    .mockReturnValue({ ...snapshot, connection: "offline" });
  const target = TabTargetSchema.parse({
    kind: "page",
    guest: true,
    computerId: machine.id,
    url: "https://guest.test/",
  });
  const open = async () => {
    const sessionId = BrowserSessionIdSchema.parse(`bsn_${crypto.randomUUID()}`);
    bridge.update.mockResolvedValueOnce({ revision: 0, sessionId });
    const tabId = beginLocalPage(client, target, machine.id)!;
    await localOpening(client, tabId)!.ready;
    return { tabId, sessionId };
  };
  await act(async () => {
    const first = await open();
    const second = await open();
    expect(listeners.size).toBe(1);
    for (const receive of listeners)
      receive({
        type: "local-tab",
        ...second,
        title: "Second page",
        url: "https://guest.test/second",
        loading: false,
        pendingUrl: null,
        progress: null,
        navigationError: null,
      });
    expect(snapshot.tabs.get(first.tabId)?.title).toBe("guest.test");
    expect(snapshot.tabs.get(second.tabId)?.title).toBe("Second page");
    client.markLocalClosed(first.tabId);
    expect(bridge.update).toHaveBeenLastCalledWith({ localPage: { type: "discard", ...first } });
    expect(listeners.size).toBe(1);
    expect(snapshot.tabs.get(second.tabId)).toBeDefined();
    client.markLocalClosed(second.tabId);
    expect(bridge.update).toHaveBeenLastCalledWith({ localPage: { type: "discard", ...second } });
    expect(listeners.size).toBe(0);
  });
  get.mockRestore();
});

it("bounds reconnect batches with 550 open pages and 20 offline closes", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  const { bridge, listeners, sessionId } = nativeBridge();
  vi.stubGlobal("opensteerDesktop", { browserPresentation: bridge });
  const snapshot = host.getSnapshot();
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId)!;
  const target = TabTargetSchema.parse({
    kind: "page",
    guest: true,
    computerId: machine.id,
    url: "https://guest.test/",
  });
  const get = vi.spyOn(host, "getSnapshot").mockReturnValue({ ...snapshot, connection: "offline" });
  const subscribe = vi.spyOn(host, "subscribe");
  const sync = vi.spyOn(host, "syncLocalTabs").mockResolvedValue({
    tabs: [],
    closeTabIds: [],
    layout: { revision: 1, items: [] },
  });
  vi.useFakeTimers();
  try {
    const ids = Array.from({ length: 570 }, () => beginLocalPage(host, target, machine.id)!);
    await Promise.all(ids.map((id) => localOpening(host, id)!.ready));
    const closed = ids.splice(550);
    for (const tabId of closed)
      for (const receive of listeners) receive({ type: "local-tab-ended", tabId, sessionId });
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).not.toHaveBeenCalled();
    get.mockRestore();
    for (const [notify] of subscribe.mock.calls.slice()) notify();
    await vi.advanceTimersByTimeAsync(100);
    const batches = sync.mock.calls.map(([input]) => TabSyncLocalInputSchema.parse(input));
    expect(batches.flatMap((batch) => batch.closedTabIds ?? [])).toEqual(closed);
    expect(batches.filter((batch) => batch.tabs.length).map((batch) => batch.tabs.length)).toEqual([
      500, 50,
    ]);
    expect(batches.flatMap((batch) => batch.tabs.map(({ tabId }) => tabId))).toEqual(ids);
  } finally {
    vi.useRealTimers();
    host.dispose();
  }
});

it("batches offline pages on reconnect and leaves bound pages to their Host session", async () => {
  await mount("/");
  const { bridge, listeners, sessionId } = nativeBridge();
  vi.stubGlobal("opensteerDesktop", { browserPresentation: bridge, setBadgeCount: async () => {} });
  const snapshot = client.getSnapshot();
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId)!;
  const get = vi
    .spyOn(client, "getSnapshot")
    .mockReturnValue({ ...snapshot, connection: "offline" });
  const subscribe = vi.spyOn(client, "subscribe");
  const sync = vi.spyOn(client, "syncLocalTabs");
  const register = vi.spyOn(client, "registerLocalTab");
  const ids: TabId[] = [];
  const publish = (tabId: TabId, title: string) => {
    for (const receive of listeners)
      receive({
        type: "local-tab",
        sessionId,
        tabId,
        title,
        url: "https://guest.test/next",
        loading: false,
        pendingUrl: null,
        navigationError: null,
        progress: 0.8,
      });
  };
  await act(async () => {
    for (let n = 0; n < 3; n++) {
      const target = TabTargetSchema.parse({
        kind: "page",
        guest: true,
        computerId: machine.id,
        url: "https://guest.test/",
      });
      const id = beginLocalPage(client, target, machine.id)!;
      ids.push(id);
      await localOpening(client, id)!.ready;
      publish(id, "Offline");
    }
    get.mockRestore();
    for (const [notify] of subscribe.mock.calls.slice()) notify();
  });
  await until("Missing reconnect batch", () => expect(sync).toHaveBeenCalledOnce());
  expect(sync.mock.calls[0]![0].tabs.map((row) => row.tabId)).toEqual(ids);
  expect(register).not.toHaveBeenCalled();
  const viewer = vi
    .spyOn(client, "tabViewer")
    .mockImplementation((id) =>
      id === ids[0] ? { kind: "page", surfaceId: ids[0], sessionId } : null,
    );
  await act(async () => {
    for (const id of ids) {
      publish(id, "First");
      publish(id, "Latest");
    }
  });
  await until("Missing navigation batch", () => expect(sync).toHaveBeenCalledTimes(2));
  const updates = sync.mock.calls[1]![0].tabs;
  expect(updates).toMatchObject(ids.slice(1).map((tabId) => ({ tabId, title: "Latest" })));
  for (const row of updates) {
    expect(row).not.toHaveProperty("progress");
    expect(snapshot.tabs.get(row.tabId)?.progress).not.toBe(0.8);
  }
  viewer.mockRestore();
  await act(async () => {
    for (const id of ids) client.markLocalClosed(id);
  });
});

it.each([
  [{ code: "not_found" }, 1],
  [{ code: "forbidden" }, 1],
  [{ status: 403 }, 1],
  [{ status: 503 }, 6],
] as const)("limits close retries after %j", async (error, attempts) => {
  await mount("/");
  const snapshot = client.getSnapshot();
  const send = vi.fn(async () => {
    throw error;
  });
  vi.useFakeTimers();
  try {
    reconcileClose(
      client,
      { deploymentId: snapshot.deploymentId, userId: snapshot.user!.id },
      send,
    );
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
      const before = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(send).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(60000);
    expect(send).toHaveBeenCalledTimes(attempts);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps place and agent consumers asleep during address-bar updates", async () => {
  await mount("/");
  const { key: id } = pageTab(client);
  const root = createRoot(document.createElement("div"));
  const placeRender = vi.fn();
  const agentRender = vi.fn();
  function Place() {
    placeRender(usePlace(client, id)?.title);
    return null;
  }
  function Agents() {
    agentRender(usePlaceAgents(client, id));
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <>
          <Place />
          <Agents />
        </>,
      ),
    );
    placeRender.mockClear();
    agentRender.mockClear();
    const url = "https://loading.test/";
    await act(async () => {
      client.patchLocalTab(id, { progress: 0.5, pendingUrl: url });
      client.patchLocalTab(id, {
        history: { index: 0, entries: [{ index: 0, url, title: "Loading" }] },
      });
      client.patchLocalTab(id, {
        navigationError: { kind: "dns", code: "net::ERR_NAME_NOT_RESOLVED", failedUrl: url },
      });
    });
    expect(placeRender).not.toHaveBeenCalled();
    expect(agentRender).not.toHaveBeenCalled();
    await act(async () => client.patchLocalTab(id, { title: "New display title" }));
    expect(placeRender).toHaveBeenLastCalledWith("New display title");
  } finally {
    await act(async () => root.unmount());
  }
});
