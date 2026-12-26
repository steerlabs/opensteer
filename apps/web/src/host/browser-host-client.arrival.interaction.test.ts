// @vitest-environment happy-dom

import { MockHostClient, MockPersonalHost } from "@opensteer/client/mock";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBrowserHostClient } from "./browser-host-client.js";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  window.localStorage.clear();
});
const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const picture = { assets: [{ path: "chart.png", variant: "original" as const }] };

/** A client whose Host is still to come, and what was asked of the Host. */
function early() {
  const seed = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(seed);
  const asked: string[] = [];
  const arrival = Promise.withResolvers<void>();
  const client = createBrowserHostClient({
    arrival: arrival.promise,
    baseUrl: "http://localhost:3000",
    capabilities: async () => {
      await arrival.promise;
      return ["message-execution-v1"];
    },
    fetch: async (input, init) => {
      asked.push(new URL(String(input)).pathname.slice("/v1/rpc/".length));
      if (asked.at(-1) === "tasks.search")
        return Response.json({ data: { matches: [] }, ok: true });
      return host.fetch(input, init);
    },
    webSocketFactory: () => host.connect(),
  });
  disposals.push(() => (client.dispose(), host.dispose()));
  return { arrival, asked, client, seed };
}

it("until its Host is there, answers what a view asked once it is, and never does what was pressed", async () => {
  const { arrival, asked, client, seed } = early();
  const threadId = seed.getSnapshot().threads[0]!.id;
  // What message search, Settings, a plugin's card and a picture ask as they open.
  const reads = [
    client.rpc["tasks.search"]({ query: "invoice" }),
    client.rpc["browser.sources.get"]({}),
    client.rpc["plugins.page.view"]({ pluginId: "notes", theme: "dark" }),
    client.rpc["asset.urls"](picture),
    // Typing @ in a message, and pressing a link to a file.
    client.rpc["file.search"]({ place: { threadId }, query: "notes" }),
    client.rpc["file.open"]({ source: { kind: "path", path: "notes.md" }, threadId }),
  ];
  const left = new AbortController();
  const abandoned = client.rpc["sessions.list"]({}, { signal: left.signal });
  left.abort();
  await expect(abandoned).rejects.toThrow();
  const pressed = client.dispatch({
    idempotencyKey: crypto.randomUUID(),
    type: "thread.rename",
    threadId,
    title: "Pressed too early",
  });
  await expect(pressed).rejects.toThrow();
  expect(client.connection.getSnapshot().scope).toBeNull();
  expect(asked).toEqual([]);

  arrival.resolve();
  await Promise.all(reads);
  await vi.waitFor(() => expect(client.getSnapshot().connection).toBe("connected"));
  expect(asked).toEqual(
    expect.arrayContaining([
      "tasks.search",
      "browser.sources.get",
      "plugins.page.view",
      "asset.urls",
      "file.search",
      "file.open",
    ]),
  );
  expect(asked).not.toContain("commands.dispatch");
  expect(asked).not.toContain("sessions.list");
  expect(client.connection.getSnapshot().scope).not.toBeNull();
});

it("answers a search and a picture after a start of 46 seconds, given up at 30 and asked again", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { arrival, asked, client } = early();
  const open = (signal?: AbortSignal) => [
    client.rpc["tasks.search"]({ query: "invoice" }, signal && { signal }),
    client.rpc["asset.urls"](picture, signal && { signal }),
  ];
  // The app that asked is off the screen from the 30th second.
  const shown = new AbortController();
  const given = Promise.allSettled(open(shown.signal));
  await vi.advanceTimersByTimeAsync(30_000);
  shown.abort();
  expect((await given).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
  await vi.advanceTimersByTimeAsync(16_000);
  arrival.resolve();
  const answers = await Promise.all(open());
  expect(answers.map(({ ok }) => ok)).toEqual([true, true]);
  expect(asked.filter((name) => name === "tasks.search")).toHaveLength(1);
});

it("asks for a linked task with the first shell, before the workspace mounts", async () => {
  const seed = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(seed);
  const threadId = seed.getSnapshot().threads[0]!.id;
  const frames: unknown[] = [];
  window.history.replaceState(null, "", `/tasks/${threadId}?message=one`);
  const client = createBrowserHostClient({
    capabilities: [],
    fetch: host.fetch,
    webSocketFactory: () => {
      const socket = host.connect();
      const send = socket.send.bind(socket);
      vi.spyOn(socket, "send").mockImplementation((data) => {
        if (typeof data === "string") frames.push(JSON.parse(data));
        send(data);
      });
      return socket;
    },
  });
  try {
    await client.load();
    expect(frames[0]).toMatchObject({
      type: "client.attach",
      selected: { scope: { kind: "thread", threadId } },
    });
    client.activateThread(threadId);
    expect(frames).not.toContainEqual(expect.objectContaining({ type: "client.subscribe" }));
  } finally {
    window.history.replaceState(null, "", "/");
    client.dispose();
    host.dispose();
  }
});

it("opens the browser socket during discovery but attaches only under the resolved Home", async () => {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const discovery = Promise.withResolvers<string>();
  const open = vi.fn(host.connect);
  const client = createBrowserHostClient({
    capabilities: [],
    discovery: discovery.promise,
    fetch: host.fetch,
    webSocketFactory: open,
  });
  try {
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(open.mock.results[0]!.value.sent).toEqual([]);
    expect(client.connection.getSnapshot().scope).toBeNull();
    discovery.resolve("verified-home");
    await client.load();
    expect(client.connection.getSnapshot().scope?.authorityKey).toBe("verified-home");
  } finally {
    client.dispose();
    host.dispose();
  }
});
