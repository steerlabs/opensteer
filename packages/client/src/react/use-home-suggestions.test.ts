// @vitest-environment happy-dom
import { rpcSuccess } from "@opensteer/protocol";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostClient } from "../host/client.js";
import {
  homeSetupStarter,
  unfinishedHomeSetupStarter,
  type HomeSuggestion,
} from "../host/home-suggestions.js";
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

function Reader({ client }: { client: HostClient | null }) {
  result = useHomeSuggestions(client);
  return null;
}

function render(client: HostClient | null) {
  return act(async () => root.render(createElement(Reader, { client })));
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
      value: { setup: "done", items: items.map((item) => ({ ...item })) },
    },
  });
}

it("stays empty without a client or a Suggestions plugin the Home recorded", async () => {
  const { host, list, call } = mock();
  await render(null);
  expect(result.starters).toEqual([]);
  act(() => result.dismiss("one"));

  await render(host);
  expect(result.starters).toEqual([]);
  expect(list).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
  expect(host.enginePlugins.engine.status).toBe("idle");
});

it("reads the recorded plugin by its ID and shows nothing while it is off or removed", async () => {
  const { host, list, call } = mock({ items: [one] });
  await render(host);
  expect(result.starters).toEqual([homeSetupStarter]);
  expect(list).toHaveBeenLastCalledWith({ pluginId }, expect.anything());
  expect(call).toHaveBeenCalledTimes(1);

  const access = (rule: "allow" | "refuse") =>
    act(async () => {
      await host.setAccess({ kind: "plugin", pluginId, source: { kind: "plugin" }, rule });
    });
  await access("refuse");
  expect(result.starters).toEqual([]);
  expect(call).toHaveBeenCalledTimes(1);
  await access("allow");
  expect(result.starters).toEqual([homeSetupStarter]);
  expect(call).toHaveBeenCalledTimes(2);

  await act(async () => {
    await host.dispatch({ type: "plugins.remove", pluginId, idempotencyKey: crypto.randomUUID() });
  });
  expect(result.starters).toEqual([]);
  expect(call).toHaveBeenCalledTimes(2);
});

it("aborts a read a newer notice replaces and keeps what was shown after a failed read", async () => {
  const { host, call } = mock({ setup: "done", items: [one] });
  const stale = Promise.withResolvers<CallResult>();
  call.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(response([two]));
  await render(host);
  const signal = call.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);

  await act(async () => host.pluginsChanged(change));
  expect(signal?.aborted).toBe(true);
  expect(result.starters).toEqual([two]);
  await act(async () => stale.resolve(response([one])));
  expect(result.starters).toEqual([two]);

  call.mockRejectedValueOnce(new Error("Read failed"));
  await act(async () => host.pluginsChanged(change));
  expect(result.starters).toEqual([two]);
  await act(async () => host.pluginsChanged(change));
  expect(result.starters).toEqual([one]);
});

it("shows Set up Opensteer once plugins answer, where the Home was still starting", async () => {
  const { host, call } = mock({ items: [] });
  let engine: Parameters<HostClient["subscribePluginEngine"]>[0] = () => undefined;
  vi.spyOn(host, "subscribePluginEngine").mockImplementation((listener) => {
    engine = listener;
    return () => undefined;
  });
  const down = new Error("Plugins are starting");
  call.mockRejectedValueOnce(down).mockRejectedValueOnce(down);
  await render(host);
  expect(result.starters).toEqual([]);
  // It is asked once more at first; still down, it waits and does not ask again and again.
  await act(async () => engine({ status: "ready" }));
  await act(async () => engine({ status: "ready" }));
  expect(call).toHaveBeenCalledTimes(2);
  expect(result.starters).toEqual([]);
  await act(async () => engine({ status: "starting" }));
  await act(async () => engine({ status: "ready" }));
  expect(call).toHaveBeenCalledTimes(3);
  expect(result.starters).toEqual([homeSetupStarter]);
});

it("keeps a way back for someone who began setup and did not finish", async () => {
  const { host } = mock({ setup: "started", items: [one] });
  await render(host);
  expect(result.starters).toEqual([unfinishedHomeSetupStarter, one]);
  await act(async () => result.dismiss(homeSetupStarter.id));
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
  expect(result.starters).toEqual([]);
});

it("hides a dismissed card at once, keeps it hidden from a read in flight, and restores a failed one", async () => {
  const { host, call } = mock({ setup: "done", items: [one, two] });
  await render(host);
  expect(result.starters).toEqual([one, two]);

  // A read that began before the dismissal still has the card: the dismissal stays.
  const inFlight = Promise.withResolvers<CallResult>();
  call.mockReturnValueOnce(inFlight.promise);
  await act(async () => host.pluginsChanged(change));
  await act(async () => result.dismiss(one.id));
  expect(result.starters).toEqual([two]);
  await act(async () => inFlight.resolve(response([one, two])));
  expect(result.starters).toEqual([two]);

  const failing = Promise.withResolvers<CallResult>();
  call.mockReturnValueOnce(failing.promise);
  act(() => result.dismiss(two.id));
  expect(result.starters).toEqual([]);
  expect(call).toHaveBeenLastCalledWith(
    expect.objectContaining({ tool: "dismiss", input: { id: two.id } }),
    undefined,
  );
  await act(async () => failing.reject(new Error("Dismiss failed")));
  expect(result.starters).toEqual([two]);
});

it("routes the setup starter's dismissal to setSetup and shows the suggestions behind it", async () => {
  const { host, call } = mock({ items: [one] });
  await render(host);
  expect(result.starters).toEqual([homeSetupStarter]);

  const mutation = Promise.withResolvers<CallResult>();
  call.mockReturnValueOnce(mutation.promise);
  act(() => result.dismiss(homeSetupStarter.id));
  expect(result.starters).toEqual([one]);
  expect(call.mock.calls[1]?.[0]).toMatchObject({
    tool: "setSetup",
    input: { state: "dismissed" },
  });
  await act(async () =>
    mutation.resolve(
      rpcSuccess({
        version: 1,
        result: { status: "unknown", reason: "It may have taken effect." },
      }),
    ),
  );
  expect(result.starters).toEqual([homeSetupStarter]);
  expect(call).toHaveBeenCalledTimes(2);
});

it("checks suggestion expiry again when rendering", async () => {
  const time = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-07T12:00:00Z"));
  const { host } = mock({
    setup: "done",
    items: [{ ...one, expiresAt: "2026-12-07T12:00:01Z" }, two],
  });
  await render(host);
  expect(result.starters).toEqual([one, two]);
  time.mockReturnValue(Date.parse("2026-12-07T12:00:01Z"));
  await render(host);
  expect(result.starters).toEqual([two]);
});
