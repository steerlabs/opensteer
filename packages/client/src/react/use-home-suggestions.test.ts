// @vitest-environment happy-dom
import { rpcSuccess } from "@opensteer/protocol";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostClient } from "../host/client.js";
import { homeSetupStarter, type HomeSuggestion } from "../host/home-suggestions.js";
import { unwrapRpcResult } from "../host/host-session-client.js";
import { MockHostClient, type MockHostClientOptions } from "../mock/mock-host-client.js";
import { useHomeSuggestions } from "./index.js";

const pluginId = "plg_suggestions";
const one = {
  id: "one",
  title: "Plan the week",
  detail: "Use my calendar",
  text: "Help me plan the week",
};
const two = {
  id: "two",
  title: "Review the week",
  detail: "Use my notes",
  text: "Summarize this week",
};
const three = {
  id: "three",
  title: "Prepare a draft",
  detail: "Use my notes",
  text: "Draft this week's update",
};

let root: ReturnType<typeof createRoot>;
let result: ReturnType<typeof useHomeSuggestions>;
let clients: MockHostClient[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  clients = [];
});

afterEach(() => {
  act(() => root.unmount());
  for (const client of clients) client.dispose();
  vi.unstubAllGlobals();
});

function Reader({ client, frozen }: { client: HostClient | null; frozen: boolean }) {
  result = useHomeSuggestions(client, { frozen });
  return null;
}

function render(client: HostClient | null, frozen = false) {
  return act(async () => root.render(createElement(Reader, { client, frozen })));
}

function mock(suggestions?: MockHostClientOptions["suggestions"]) {
  const host = new MockHostClient(suggestions ? { suggestions } : {});
  clients.push(host);
  const rpc = host.rpc;
  const list = vi.fn(rpc["plugins.installed.list"]);
  const call = vi.fn(rpc["plugins.call"]);
  Object.defineProperty(host, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => {
        if (name === "plugins.installed.list") return list;
        if (name === "plugins.call") return call;
        return Reflect.get(target, name);
      },
    }),
  });
  return { host, list, call, serverCall: rpc["plugins.call"] };
}

type CallResult = Awaited<ReturnType<HostClient["rpc"]["plugins.call"]>>;
const change = { dataPluginIds: [pluginId] };

function response(items: readonly HomeSuggestion[]): CallResult {
  return rpcSuccess({
    version: 1,
    result: {
      status: "completed",
      execution: {
        ok: true,
        value: { ok: true, value: { setup: "done", items: items.map((item) => ({ ...item })) } },
        toolCalls: [],
      },
    },
  });
}

it("stays empty without a client or installed Suggestions plugin", async () => {
  const { host, list, call } = mock();
  await render(null);
  expect(result).toMatchObject({ setup: null, items: [], starters: [], loading: false });
  act(() => {
    result.dismiss("one");
    result.dismissSetup();
  });
  expect(list).not.toHaveBeenCalled();

  await render(host);
  expect(result).toMatchObject({ setup: null, items: [], starters: [], loading: false });
  expect(list).toHaveBeenCalledTimes(1);
  expect(call).not.toHaveBeenCalled();
  expect(host.enginePlugins.engine.status).toBe("idle");
});

it("rediscovers on resync and clears even a frozen display when Suggestions is off or removed", async () => {
  const { host, list, call } = mock({ items: [one] });
  await render(host);
  expect(result.starters).toEqual([homeSetupStarter]);
  await act(async () => host.pluginsChanged());
  expect(list).toHaveBeenCalledTimes(2);
  expect(call).toHaveBeenCalledTimes(2);

  const access = (value: "all" | "off") =>
    host.dispatch({
      type: "plugins.access.set",
      pluginId,
      access: value,
      idempotencyKey: crypto.randomUUID(),
    });
  await render(host, true);
  await act(async () => {
    await access("off");
  });
  expect(result).toMatchObject({ setup: null, items: [], starters: [], loading: false });
  expect(call).toHaveBeenCalledTimes(2);

  await act(async () => {
    await access("all");
  });
  await render(host);
  expect(result.starters).toEqual([homeSetupStarter]);
  expect(call).toHaveBeenCalledTimes(3);
  await act(async () => {
    await host.dispatch({ type: "plugins.remove", pluginId, idempotencyKey: crypto.randomUUID() });
  });
  expect(result).toMatchObject({ setup: null, items: [], starters: [], loading: false });
  expect(call).toHaveBeenCalledTimes(3);
});

it("aborts stale reads and settles a read error until the next notice", async () => {
  const { host, list, call } = mock({ setup: "done", items: [one] });
  const stale = Promise.withResolvers<CallResult>();
  call.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(response([two]));
  await render(host);
  expect(result.loading).toBe(true);
  const signal = call.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);

  await act(async () => host.pluginsChanged(change));
  expect(signal?.aborted).toBe(true);
  expect(result.starters).toEqual([two]);
  await act(async () => stale.resolve(response([one])));
  expect(result.starters).toEqual([two]);
  expect(list).toHaveBeenCalledTimes(1);

  call.mockRejectedValueOnce(new Error("Read failed"));
  await act(async () => host.pluginsChanged(change));
  expect(result).toMatchObject({ setup: null, items: [], starters: [], loading: false });
  expect(call).toHaveBeenCalledTimes(3);
  await act(async () => host.pluginsChanged(change));
  expect(result.starters).toEqual([one]);
});

it("aborts a read when its client is removed", async () => {
  const { host, call } = mock({ setup: "done", items: [one] });
  const pending = Promise.withResolvers<CallResult>();
  call.mockReturnValueOnce(pending.promise);
  await render(host);
  const signal = call.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);

  await render(null);
  expect(signal?.aborted).toBe(true);
  await act(async () => pending.resolve(response([one])));
  expect(result).toMatchObject({ setup: null, items: [], starters: [], loading: false });
});

it("holds cards while frozen, immediately dismisses a card and flushes the latest items on blur", async () => {
  const { host, serverCall } = mock({ setup: "done", items: [one, two] });
  const tool = async (name: string, input: Parameters<typeof serverCall>[0]["input"]) =>
    unwrapRpcResult(
      await serverCall({ pluginId, tool: name, input, idempotencyKey: crypto.randomUUID() }),
    );
  await render(host);
  expect(result.starters).toEqual([one, two]);
  await render(host, true);
  await act(async () => {
    await tool("upsert", { items: [three] });
  });
  expect(result.items).toEqual([three, one, two]);
  expect(result.starters).toEqual([one, two]);

  await act(async () => result.dismiss(one.id));
  expect(result.starters).toEqual([two]);
  await act(async () => {
    await tool("upsert", { items: [one] });
  });
  expect(result.items).toEqual([three, two]);
  await render(host);
  expect(result.starters).toEqual([three, two]);
});

it("rolls back an unknown setup dismissal without retrying and routes the setup ID to setSetup", async () => {
  const { host, call } = mock({ items: [one] });
  await render(host);
  await render(host, true);

  const mutation = Promise.withResolvers<CallResult>();
  call.mockReturnValueOnce(mutation.promise);
  act(() => result.dismiss(homeSetupStarter.id));
  expect(result.starters).toEqual([]);
  expect(call.mock.calls[1]?.[0]).toMatchObject({
    tool: "setSetup",
    input: { state: "dismissed" },
  });

  await act(async () =>
    mutation.resolve(rpcSuccess({ version: 1, result: { status: "unknown" } })),
  );
  expect(result.starters).toEqual([homeSetupStarter]);
  expect(call).toHaveBeenCalledTimes(2);
  await act(async () => result.dismissSetup());
  expect(result.setup).toBe("dismissed");
  expect(result.starters).toEqual([]);
  await render(host);
  expect(result.starters).toEqual([one]);
});

it("does not restore an optimistically dismissed card when a newer server read removed it", async () => {
  const { host, call, serverCall } = mock({ setup: "done", items: [one, two] });
  await render(host);
  await render(host, true);

  const mutation = Promise.withResolvers<CallResult>();
  call.mockReturnValueOnce(mutation.promise);
  act(() => result.dismiss(one.id));
  expect(result.starters).toEqual([two]);
  await act(async () => {
    await serverCall({
      pluginId,
      tool: "remove",
      input: { ids: [one.id] },
      idempotencyKey: crypto.randomUUID(),
    });
  });
  await act(async () => mutation.reject(new Error("Dismiss failed")));
  expect(result.items).toEqual([two]);
  expect(result.starters).toEqual([two]);
});

it("checks suggestion expiry again when rendering", async () => {
  const time = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-07T12:00:00Z"));
  const { host } = mock({
    setup: "started",
    items: [{ ...one, expiresAt: "2026-12-07T12:00:01Z" }, two],
  });
  await render(host);
  expect(result.starters).toEqual([one, two]);
  await render(host, true);
  time.mockReturnValue(Date.parse("2026-12-07T12:00:01Z"));
  await render(host, true);
  expect(result.starters).toEqual([two]);
  await render(host);
  expect(result.starters).toEqual([two]);
});

it("shows the first loaded starters when the plugin appears while already frozen", async () => {
  const { host, list, call } = mock({ setup: "offered", items: [] });
  const realList = list.getMockImplementation()!;
  let seeded = false;
  list.mockImplementation((input, options) =>
    seeded
      ? realList(input, options)
      : Promise.resolve(
          rpcSuccess({
            engine: { status: "idle" as const },
            plugins: [],
            local: [],
            cursor: null,
          }),
        ),
  );
  await render(host, true);
  expect(result.starters).toEqual([]);
  expect(call).not.toHaveBeenCalled();

  seeded = true;
  await act(async () => host.pluginsChanged({ pluginIds: [pluginId] }));
  await vi.waitFor(() => expect(result.starters).toEqual([homeSetupStarter]));
});
