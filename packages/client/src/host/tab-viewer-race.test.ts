import {
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  TabSchema,
  createId,
} from "@opensteer/core";
import type { TabCommandResult } from "@opensteer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost, MockPersonalSocket } from "../mock/mock-personal-host.js";
import { HttpHostClient, type WebSocketClient } from "./host-session-client.js";
import { TabStore } from "./tab-store.js";
import { createTabsClient } from "./tabs-client.js";

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
});

const listed = TabSchema.parse({
  tabId: "listed-tab",
  kind: "page",
  title: "Ada Lovelace",
  computer: { computerId: createId("runner"), name: "Studio Mac" },
  groupId: null,
  state: "open",
  openedBy: "person",
  usedBy: [],
  createdAt: "2026-11-15T12:00:00.000Z",
  updatedAt: "2026-11-15T12:00:00.000Z",
  url: "https://ada.example/",
  profile: null,
});

it("keeps a tab inventory read that lands before the viewer is known", async () => {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const tabRead = Promise.withResolvers<void>();
  const held: (() => void)[] = [];
  let attachReleased = false;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const response = await host.fetch(input, init);
      if (
        !url.pathname.endsWith("/resources.detail.get") ||
        JSON.parse(url.searchParams.get("input")!).kind !== "tab"
      )
        return response;
      const body = (await response.json()) as {
        ok: true;
        data: { data: { tabs: { tabs: unknown[] } } };
      };
      body.data.data.tabs.tabs = [listed];
      queueMicrotask(tabRead.resolve);
      return Response.json(body);
    },
    // The shell cut that names the viewer arrives only after the tab inventory read landed.
    webSocketFactory: () => {
      const socket = host.connect() as unknown as WebSocketClient;
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        if (attachReleased) return send(data);
        held.push(() => send(data));
      };
      return socket;
    },
    capabilities: [],
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  disposals.push(client.watchPersonalResource("tab", () => {}));
  const loading = client.load();
  await tabRead.promise;
  await vi.waitFor(() => expect(client.getSnapshot().tabs.get(listed.tabId)).toBeDefined());
  attachReleased = true;
  for (const send of held.splice(0)) send();
  await loading;
  await vi.waitFor(() =>
    expect(client.getSnapshot().tabs.get(listed.tabId)?.title).toBe("Ada Lovelace"),
  );
});

it("does not bind a tab activation whose reconnect was cancelled before the answer", async () => {
  const answer = Promise.withResolvers<TabCommandResult>();
  const dispatch = vi.fn(() => answer.promise);
  const activated = vi.fn();
  const tabs = createTabsClient({
    store: new TabStore(),
    dispatch,
    activated,
  });
  const abort = new AbortController();
  const opening = tabs.activateTab(listed.tabId, { signal: abort.signal });
  expect(dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ type: "tab.activate", tabId: listed.tabId }),
    abort.signal,
  );
  abort.abort();
  answer.resolve({
    type: "tab.activate",
    tab: listed,
    viewer: {
      kind: "page",
      sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001"),
      surfaceId: BrowserSurfaceIdSchema.parse(listed.tabId),
    },
  });
  await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  expect(activated).not.toHaveBeenCalled();
});

it("binds open page tabs from tab resource pageSessions without activateTab and clears on invalidation", async () => {
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000009");
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const response = await host.fetch(input, init);
      if (
        !url.pathname.endsWith("/resources.detail.get") ||
        JSON.parse(url.searchParams.get("input")!).kind !== "tab"
      )
        return response;
      const body = (await response.json()) as {
        ok: true;
        data: { data: { tabs: { tabs: unknown[] }; pageSessions?: Record<string, string> } };
      };
      body.data.data.tabs.tabs = [listed];
      body.data.data.pageSessions = { [listed.tabId]: sessionId };
      return Response.json(body);
    },
    webSocketFactory: () => host.connect() as unknown as WebSocketClient,
    capabilities: ["browser-target-control-v1"],
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  disposals.push(client.watchPersonalResource("tab", () => {}));
  await client.load();
  await vi.waitFor(() =>
    expect(client.tabViewer(listed.tabId)).toEqual({
      kind: "page",
      sessionId,
      surfaceId: listed.tabId,
    }),
  );
  expect(client.getSnapshot().browserSessions.some((session) => session.id === sessionId)).toBe(
    true,
  );
  // Stable object identity across reads without changes.
  const viewerRef = client.tabViewer(listed.tabId);
  expect(client.tabViewer(listed.tabId)).toBe(viewerRef);
  // Invalidation clears the resource-supplied binding so SelectedPlace falls back to activateTab.
  expect(client.invalidatePageBinding(listed.tabId)).toBe(true);
  expect(client.tabViewer(listed.tabId)).toBeNull();
  expect(client.invalidatePageBinding(listed.tabId)).toBe(false);
});

it("refuses to reinstall a rejected resource binding from an in-flight read and publishes binding-only changes", async () => {
  const sessionA = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000010");
  const sessionB = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000011");
  let currentSessions: Record<string, string> = { [listed.tabId]: sessionA };
  let tabReadCount = 0;
  let currentRevision: string | null = null;
  let liveSocket: ReturnType<MockPersonalHost["connect"]> | null = null;
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const response = await host.fetch(input, init);
      if (
        !url.pathname.endsWith("/resources.detail.get") ||
        JSON.parse(url.searchParams.get("input")!).kind !== "tab"
      )
        return response;
      tabReadCount += 1;
      const body = (await response.json()) as {
        ok: true;
        data: {
          revision: string;
          data: { tabs: { tabs: unknown[] }; pageSessions?: Record<string, string> };
        };
      };
      if (currentRevision !== null) body.data.revision = currentRevision;
      body.data.data.tabs.tabs = [listed];
      body.data.data.pageSessions = { ...currentSessions };
      return Response.json(body);
    },
    webSocketFactory: () => {
      const socket = host.connect();
      liveSocket = socket;
      return socket as unknown as WebSocketClient;
    },
    capabilities: ["browser-target-control-v1"],
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  let updates = 0;
  disposals.push(
    client.subscribe(() => {
      updates += 1;
    }),
  );
  disposals.push(client.watchPersonalResource("tab", () => {}));
  const viewerSession = () => {
    const viewer = client.tabViewer(listed.tabId);
    return viewer?.kind === "page" ? viewer.sessionId : undefined;
  };
  await client.load();
  await vi.waitFor(() => expect(viewerSession()).toBe(sessionA));

  // Reject sessionA, then deliver a tab resource update still carrying sessionA: must NOT reinstall it.
  expect(client.invalidatePageBinding(listed.tabId)).toBe(true);
  expect(client.tabViewer(listed.tabId)).toBeNull();
  const attachFrame = await vi.waitFor(() => {
    const found = liveSocket?.sent
      .map((raw) => JSON.parse(raw) as { type?: string; generation?: number })
      .findLast((frame) => frame.type === "client.attach");
    expect(found).toBeDefined();
    return found!;
  });
  const subscriptionId = "shell";
  const generation = attachFrame.generation!;
  const readsBeforeRetry = tabReadCount;
  currentRevision = "200";
  liveSocket!.deliver({
    type: "host.resource",
    subscriptionId,
    generation,
    revisions: { tab: "200" },
  });
  await vi.waitFor(() => expect(tabReadCount).toBeGreaterThan(readsBeforeRetry));
  await Promise.resolve();
  expect(client.tabViewer(listed.tabId)).toBeNull();

  // When a newer resource read binds the same unchanged tab row to sessionB, publish the change.
  currentSessions = { [listed.tabId]: sessionB };
  currentRevision = "201";
  const before = updates;
  liveSocket!.deliver({
    type: "host.resource",
    subscriptionId,
    generation,
    revisions: { tab: "201" },
  });
  await vi.waitFor(() => expect(viewerSession()).toBe(sessionB));
  expect(updates).toBeGreaterThan(before);
  // A late invalidation from stale sessionA must not clear sessionB's newer binding.
  expect(client.invalidatePageBinding(listed.tabId, sessionA)).toBe(false);
  expect(viewerSession()).toBe(sessionB);
});

it.each(["during", "after"] as const)(
  "ends on the session the Host names when an activation answers %s a read that names another",
  async (answers) => {
    const session = (at: number) =>
      BrowserSessionIdSchema.parse(`bsn_00000000-0000-4000-8000-0000000000${at}`);
    const [first, activated, latest] = [session(20), session(21), session(22)];
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
    const reads: { readonly since: string | undefined; answer(sessionId: string): void }[] = [];
    let socket: ReturnType<MockPersonalHost["connect"]> | undefined;
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/commands.dispatch")) {
          started.resolve();
          await release.promise;
          const viewer = {
            kind: "page",
            sessionId: activated,
            surfaceId: BrowserSurfaceIdSchema.parse(listed.tabId),
          };
          return Response.json({ ok: true, data: { type: "tab.activate", tab: listed, viewer } });
        }
        const asked = JSON.parse(url.searchParams.get("input") ?? "{}") as {
          kind?: string;
          since?: string;
        };
        if (!url.pathname.endsWith("/resources.detail.get") || asked.kind !== "tab")
          return host.fetch(input, init);
        const answered = Promise.withResolvers<string>();
        const read = reads.push({ since: asked.since, answer: answered.resolve });
        const sessionId = await answered.promise;
        return Response.json({
          ok: true,
          data: {
            revision: String(read * 100),
            data: {
              kind: "tab",
              tabs: {
                tabs: read >= 3 && asked.since ? [] : [listed],
                layout: { revision: 0, items: [] },
                complete: true,
              },
              pageSessions: read >= 3 && asked.since ? {} : { [listed.tabId]: sessionId },
            },
            next: null,
            state: `state-${read}`,
            ...(asked.since ? { removed: [] } : {}),
          },
        });
      },
      webSocketFactory: () => (socket = host.connect()) as unknown as WebSocketClient,
      capabilities: ["browser-target-control-v1"],
    });
    disposals.push(() => {
      client.dispose();
      host.dispose();
    });
    disposals.push(client.watchPersonalResource("tab", () => {}));
    const shown = () => {
      const viewer = client.tabViewer(listed.tabId);
      return viewer?.kind === "page" ? viewer.sessionId : undefined;
    };
    const push = async (revision: number) => {
      const attach = await vi.waitFor(() => {
        const frame = socket?.sent
          .map((raw) => JSON.parse(raw) as { type?: string; generation?: number })
          .findLast(({ type }) => type === "client.attach");
        expect(frame).toBeDefined();
        return frame!;
      });
      socket!.deliver({
        type: "host.resource",
        subscriptionId: "shell",
        generation: attach.generation!,
        revisions: { tab: String(revision) },
      });
    };
    const reading = (count: number) => vi.waitFor(() => expect(reads).toHaveLength(count));
    const loading = client.load();
    await reading(1);
    reads[0]!.answer(first);
    await loading;
    await vi.waitFor(() => expect(shown()).toBe(first));

    // The page is activated, and moves on again before the app has heard of either.
    const activation = client.activateTab(listed.tabId);
    await started.promise;
    await push(200);
    await reading(2);
    expect(reads[1]!.since).toBe("state-1");
    if (answers === "after") {
      reads[1]!.answer(latest);
      await vi.waitFor(() => expect(shown()).toBe(latest));
    }
    release.resolve();
    await activation;
    expect(shown()).toBe(activated);
    if (answers === "during") {
      reads[1]!.answer(latest);
      await vi.waitFor(() => expect(client.getSnapshot().tabs.complete).toBe(true));
      expect(shown()).toBe(activated);
    }
    // Nothing of this tab changed since, so the next read says nothing of it.
    await push(300);
    await reading(3);
    expect(reads[2]!.since).toBe("state-2");
    reads[2]!.answer(latest);
    await vi.waitFor(() => expect(shown()).toBe(latest));
  },
);

it("lets go of a closed page's session, and opens it again only in one the Host names", async () => {
  const session = () => BrowserSessionIdSchema.parse(`bsn_${crypto.randomUUID()}`);
  const first = session();
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  /** What the next read of the tabs says: rows changed, tabs gone, and the sessions of pages. */
  let next = {
    tabs: [listed],
    removed: [] as string[],
    pageSessions: { [listed.tabId]: first } as Record<string, string>,
  };
  let reads = 0;
  let socket: ReturnType<MockPersonalHost["connect"]> | undefined;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const asked = JSON.parse(url.searchParams.get("input") ?? "{}") as {
        kind?: string;
        since?: string;
      };
      if (!url.pathname.endsWith("/resources.detail.get") || asked.kind !== "tab")
        return host.fetch(input, init);
      const { pageSessions, removed, tabs } = next;
      const layout = { revision: 0, items: [] };
      return Response.json({
        ok: true,
        data: {
          revision: String(++reads * 100),
          data: { kind: "tab", tabs: { tabs, layout, complete: true }, pageSessions },
          next: null,
          state: `state-${reads}`,
          ...(asked.since ? { removed } : {}),
        },
      });
    },
    webSocketFactory: () => (socket = host.connect()) as unknown as WebSocketClient,
    capabilities: ["browser-target-control-v1"],
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  disposals.push(client.watchPersonalResource("tab", () => {}));
  const bound = () => {
    const viewer = client.tabViewer(listed.tabId);
    return {
      sessions: client.getSnapshot().browserSessions.map(({ id }) => id),
      viewer: viewer?.kind === "page" ? viewer.sessionId : undefined,
    };
  };
  const read = async (said: Partial<typeof next>) => {
    next = { tabs: [], removed: [], pageSessions: {}, ...said };
    const attach = await vi.waitFor(() => {
      const frame = socket?.sent
        .map((raw) => JSON.parse(raw) as { type?: string; generation?: number })
        .findLast(({ type }) => type === "client.attach");
      expect(frame).toBeDefined();
      return frame!;
    });
    const landed = reads + 1;
    socket!.deliver({
      type: "host.resource",
      subscriptionId: "shell",
      generation: attach.generation!,
      revisions: { tab: String(landed * 100) },
    });
    await vi.waitFor(() => {
      expect(reads).toBe(landed);
      expect(client.getSnapshot().tabs.complete).toBe(true);
    });
  };
  await client.load();
  await vi.waitFor(() => expect(bound()).toEqual({ sessions: [first], viewer: first }));

  // The same page in another session: the one it left is nobody's.
  const second = session();
  await read({ tabs: [listed], pageSessions: { [listed.tabId]: second } });
  expect(bound()).toEqual({ sessions: [second], viewer: second });

  // Closed here, and read once more before the Host has closed it.
  client.markLocalClosed(listed.tabId);
  await read({});
  await read({ removed: [listed.tabId] });
  expect(bound()).toEqual({ sessions: [], viewer: undefined });
});

it("binds the returned page viewer immediately on openTab without an extra activateTab round trip", async () => {
  const store = new TabStore();
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000010");
  const surfaceId = BrowserSurfaceIdSchema.parse(listed.tabId);
  const viewer = { kind: "page" as const, sessionId, surfaceId };
  const activated = vi.fn();
  const tabs = createTabsClient({
    store,
    activated,
    dispatch: async (command): Promise<TabCommandResult> => {
      if (command.type !== "tab.open") throw new Error(`Unexpected command ${command.type}`);
      return {
        type: "tab.open",
        tab: listed,
        layout: { revision: 1, items: [{ kind: "tab", tabId: listed.tabId }] },
        viewer,
      };
    },
  });
  const opened = await tabs.openTab({ kind: "page", guest: true, url: "https://ada.example/" });
  expect(opened.tabId).toBe(listed.tabId);
  expect(store.get(listed.tabId)?.tabId).toBe(listed.tabId);
  expect(activated).toHaveBeenCalledExactlyOnceWith(listed, viewer, false, "open");
});

const openTarget = { kind: "page", guest: true, url: "https://ada.example/" } as const;
const openViewer = {
  kind: "page" as const,
  sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000012"),
  surfaceId: BrowserSurfaceIdSchema.parse(listed.tabId),
};
const newerViewer = {
  ...openViewer,
  sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000013"),
};
const openLayout = (revision: number) => ({
  revision,
  items: [{ kind: "tab" as const, tabId: listed.tabId }],
});

it("drops a delayed open viewer after a close and reopen of the same tab", async () => {
  const opening = Promise.withResolvers<TabCommandResult>();
  const activated = vi.fn();
  const tabs = createTabsClient({
    store: new TabStore(),
    activated,
    dispatch: async (command): Promise<TabCommandResult> => {
      switch (command.type) {
        case "tab.open":
          return opening.promise;
        case "tab.close":
          return {
            type: command.type,
            closed: [listed.tabId],
            failed: [],
            layout: { revision: 2, items: [] },
          };
        case "tab.reopen":
          return { type: command.type, tab: listed, layout: openLayout(3), viewer: newerViewer };
        default:
          throw new Error(command.type);
      }
    },
  });
  const pending = tabs.openTab(openTarget);
  await tabs.closeTabs([listed.tabId]);
  await tabs.reopenTab(listed.tabId);
  opening.resolve({ type: "tab.open", tab: listed, layout: openLayout(1), viewer: openViewer });
  await pending;
  expect(activated).toHaveBeenCalledExactlyOnceWith(listed, newerViewer, false, "open");
});

it.each(["tab.open", "tab.reopen"] as const)(
  "drops a delayed %s viewer even when a newer activation finished without changing the layout",
  async (type) => {
    const opening = Promise.withResolvers<TabCommandResult>();
    const activated = vi.fn();
    const store = new TabStore();
    const tabs = createTabsClient({
      store,
      activated,
      dispatch: async (command): Promise<TabCommandResult> =>
        command.type === "tab.activate"
          ? { type: command.type, tab: listed, viewer: newerViewer }
          : opening.promise,
    });
    const pending = type === "tab.open" ? tabs.openTab(openTarget) : tabs.reopenTab(listed.tabId);
    await tabs.activateTab(listed.tabId);
    opening.resolve({ type, tab: listed, layout: openLayout(1), viewer: openViewer });
    await pending;
    expect(store.get(listed.tabId)).toEqual(listed);
    expect(activated).toHaveBeenCalledExactlyOnceWith(listed, newerViewer, false, "activate");
  },
);

it("does not overwrite a newer catalog row with a delayed reopen viewer", async () => {
  const opening = Promise.withResolvers<TabCommandResult>();
  const store = new TabStore();
  const activated = vi.fn();
  const tabs = createTabsClient({ store, activated, dispatch: () => opening.promise });
  const pending = tabs.reopenTab(listed.tabId);
  store.replaceRows([{ ...listed, title: "Newer title" }], true);
  opening.resolve({ type: "tab.reopen", tab: listed, layout: openLayout(1), viewer: openViewer });
  await pending;
  expect(store.get(listed.tabId)?.title).toBe("Newer title");
  expect(activated).not.toHaveBeenCalled();
});

it("invalidates the open viewer on 4002 and recovers with an explicit activation", async () => {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const sockets: MockPersonalSocket[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!url.pathname.endsWith("/commands.dispatch")) return host.fetch(input, init);
      const { type } = JSON.parse(String(init?.body)) as { type: string };
      const data =
        type === "tab.open"
          ? { type, tab: listed, layout: openLayout(100), viewer: openViewer }
          : { type, tab: listed, viewer: newerViewer };
      return Response.json({ ok: true, data });
    },
    webSocketFactory: (url) => {
      if (!url.includes("/browser-sessions/")) return host.connect();
      const socket = new MockPersonalSocket(() => {});
      sockets.push(socket);
      return socket;
    },
    capabilities: ["browser-target-control-v1"],
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  await client.load();
  await client.openTab(openTarget);
  expect(client.tabViewer(listed.tabId)).toEqual(openViewer);
  const release = client.retainBrowserViewer(openViewer.sessionId, listed.tabId);
  await vi.waitFor(() => expect(sockets[0]?.readyState).toBe(1));
  sockets[0]!.emit("close", { code: 4002, reason: "Stale target" });
  expect(client.tabViewer(listed.tabId)).toBeNull();
  release();
  await client.activateTab(listed.tabId);
  expect(client.tabViewer(listed.tabId)).toEqual(newerViewer);
  expect(client.invalidatePageBinding(listed.tabId)).toBe(false);
});
