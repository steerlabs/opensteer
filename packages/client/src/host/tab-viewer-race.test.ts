import {
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  TabSchema,
  createId,
} from "@opensteer/core";
import type { TabCommandResult } from "@opensteer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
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
    listApps: vi.fn(),
    getApp: vi.fn(),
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
