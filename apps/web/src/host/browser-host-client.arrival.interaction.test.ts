// @vitest-environment happy-dom

import { MockHostClient, MockPersonalHost } from "@opensteer/client/mock";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBrowserHostClient } from "./browser-host-client.js";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  window.localStorage.clear();
});
afterEach(() => vi.unstubAllGlobals());

it("until its Host is there, answers what a view asked once it is, and never does what was pressed", async () => {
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
      asked.push(new URL(String(input)).pathname);
      return host.fetch(input, init);
    },
    webSocketFactory: () => host.connect(),
  });
  // What message search, Settings, a plugin's card and a picture ask as they open.
  const reads = [
    client.rpc["tasks.search"]({ query: "invoice" }),
    client.rpc["browser.sources.get"]({}),
    client.rpc["plugins.page.view"]({ pluginId: "notes", theme: "dark" }),
    client.rpc["asset.urls"]({ assets: [{ path: "chart.png", variant: "original" }] }),
  ];
  const left = new AbortController();
  const abandoned = client.rpc["sessions.list"]({}, { signal: left.signal });
  left.abort();
  await expect(abandoned).rejects.toThrow();
  const pressed = client.dispatch({
    idempotencyKey: crypto.randomUUID(),
    type: "thread.rename",
    threadId: seed.getSnapshot().threads[0]!.id,
    title: "Pressed too early",
  });
  await expect(pressed).rejects.toThrow();
  expect(client.connection.getSnapshot().scope).toBeNull();
  expect(asked).toEqual([]);

  arrival.resolve();
  await Promise.all(reads);
  await vi.waitFor(() => expect(client.getSnapshot().connection).toBe("connected"));
  expect(asked).toEqual(
    expect.arrayContaining(["/v1/rpc/tasks.search", "/v1/rpc/browser.sources.get"]),
  );
  expect(asked).toContain("/v1/rpc/plugins.page.view");
  expect(asked).toContain("/v1/rpc/asset.urls");
  expect(asked).not.toContain("/v1/rpc/commands.dispatch");
  expect(asked).not.toContain("/v1/rpc/sessions.list");
  expect(client.connection.getSnapshot().scope).not.toBeNull();
  client.dispose();
  host.dispose();
});
