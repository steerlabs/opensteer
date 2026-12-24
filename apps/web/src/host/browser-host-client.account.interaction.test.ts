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

it("asks the Home nothing more once the app names another account", async () => {
  const seed = new MockHostClient({ latencyMs: 0 });
  const host = new MockPersonalHost(seed);
  const asked = vi.fn((input: RequestInfo | URL, init?: RequestInit) => host.fetch(input, init));
  let named = "ada";
  const client = createBrowserHostClient({
    account: { id: "ada", stands: () => named === "ada" },
    baseUrl: "http://localhost:3000",
    capabilities: [],
    fetch: asked as typeof fetch,
    webSocketFactory: () => host.connect(),
  });
  await vi.waitFor(() => expect(client.getSnapshot().connection).toBe("connected"));
  expect(client.connection.getSnapshot().scope?.accountLoginId).toBe("ada");
  await client.rpc["attention.get"]({});
  // Before the window has made its next client: this one has already lost its authority.
  named = "bea";
  asked.mockClear();
  await expect(client.rpc["attention.get"]({})).resolves.toMatchObject({ ok: false });
  await expect(
    client.dispatch({
      type: "thread.sendMessage",
      threadId: seed.getSnapshot().threads[0]!.id,
      content: [{ type: "text", text: "too late" }],
      idempotencyKey: crypto.randomUUID(),
    } as never),
  ).rejects.toThrow();
  expect(asked).not.toHaveBeenCalled();
  client.dispose();
  host.dispose();
});
