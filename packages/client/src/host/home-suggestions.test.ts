import { rpcSuccess } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import type { HostClient } from "./client.js";
import {
  buildHomeStarters,
  dismissHomeSetup,
  dismissHomeSuggestion,
  findSuggestionsPlugin,
  homeSetupStarter,
  homeSuggestionsSlug,
  parseHomeSuggestions,
  readHomeSuggestions,
} from "./index.js";
import { unwrapRpcResult } from "./host-session-client.js";

const suggestion = {
  id: "week",
  title: "Plan the week",
  detail: "Open the calendar",
  text: "Help me plan the week",
};
const nowMs = Date.parse("2026-12-07T12:00:00Z");

it("parses valid suggestions independently and keeps up to twelve unexpired items", () => {
  const expiresAt = "2026-12-07T12:00:01Z";
  const items = Array.from({ length: 13 }, (_, index) => ({ ...suggestion, id: String(index) }));
  expect(
    parseHomeSuggestions(
      {
        setup: "edited",
        items: [
          null,
          [suggestion],
          { ...suggestion, id: "" },
          { ...suggestion, id: homeSetupStarter.id },
          { ...suggestion, title: 42 },
          { ...suggestion, expiresAt: null },
          { ...suggestion, expiresAt: "invalid" },
          { ...suggestion, expiresAt: "2026-12-07T12:00:00Z" },
          { ...suggestion, expiresAt, unrelated: true },
          ...items,
        ],
      },
      nowMs,
    ),
  ).toEqual({ setup: null, items: [{ ...suggestion, expiresAt }, ...items.slice(0, 11)] });
  expect(parseHomeSuggestions(null, nowMs)).toEqual({ setup: null, items: [] });
  expect(parseHomeSuggestions({ setup: "started", items: "malformed" }, nowMs)).toEqual({
    setup: "started",
    items: [],
  });
});

it("shows only the setup starter when offered and filters expiry again at display time", () => {
  const items = [
    { ...suggestion, id: "expired", expiresAt: "2026-12-07T12:00:00Z" },
    suggestion,
    { ...suggestion, id: "second", expiresAt: "2026-12-07T12:00:01Z" },
    { ...suggestion, id: "third" },
    { ...suggestion, id: "fourth" },
  ];
  expect(buildHomeStarters({ setup: "offered", items }, { nowMs })).toEqual([homeSetupStarter]);
  expect(buildHomeStarters({ setup: null, items }, { nowMs })).toEqual([]);
  expect(buildHomeStarters({ setup: "done", items }, { nowMs })).toEqual([
    suggestion,
    { ...suggestion, id: "second" },
    { ...suggestion, id: "third" },
  ]);
  expect(buildHomeStarters({ setup: "dismissed", items }, { nowMs, maxItems: 1 })).toEqual([
    suggestion,
  ]);
});

it("discovers an exact slug without waking the engine and decodes both tool envelopes", async () => {
  const host = new MockHostClient({ suggestions: { items: [suggestion] } });
  try {
    const rpc = host.rpc;
    const list = vi.fn(rpc["plugins.installed.list"]);
    const call = vi.fn(rpc["plugins.call"]);
    const client = { rpc: { ...rpc, "plugins.installed.list": list, "plugins.call": call } };
    const { signal } = new AbortController();
    const pluginId = await findSuggestionsPlugin(client, signal);
    expect(pluginId).toBe("plg_suggestions");
    expect(list).toHaveBeenCalledWith({ slug: homeSuggestionsSlug }, { signal });
    expect(host.enginePlugins.engine.status).toBe("idle");
    expect(unwrapRpcResult(await list({ slug: "Suggestions" })).plugins).toEqual([]);
    if (!pluginId) throw new Error("Missing fixture plugin");

    expect(await readHomeSuggestions(client, pluginId, signal)).toEqual({
      setup: "offered",
      items: [suggestion],
    });
    await dismissHomeSetup(client, pluginId);
    await dismissHomeSuggestion(client, pluginId, suggestion.id);
    expect(await readHomeSuggestions(client, pluginId)).toEqual({ setup: "dismissed", items: [] });
    const inputs = call.mock.calls.map(([input]) => input);
    expect(inputs).toMatchObject([
      { tool: "get", input: {}, idempotencyKey: expect.stringMatching(/^suggestions-get:/u) },
      { tool: "setSetup", input: { state: "dismissed" } },
      { tool: "dismiss", input: { id: suggestion.id } },
      { tool: "get", input: {} },
    ]);
    expect(new Set(inputs.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(4);
    expect(call.mock.calls[0]?.[1]).toEqual({ signal });
    expect(host.getSnapshot().pluginDataVersions?.[pluginId]).toBe(2);

    const plugin = host.enginePlugins.find(pluginId)!;
    plugin.access = "off";
    expect(await findSuggestionsPlugin(client)).toBeNull();
    plugin.access = "all";
    plugin.activeVersion = null;
    expect(await findSuggestionsPlugin(client)).toBeNull();
  } finally {
    host.dispose();
  }
});

it("rejects failed tool executions and unknown receipts even inside an RPC success", async () => {
  const call = vi.fn<HostClient["rpc"]["plugins.call"]>();
  const host = new MockHostClient();
  const client = { rpc: { ...host.rpc, "plugins.call": call } };
  try {
    call.mockResolvedValueOnce(
      rpcSuccess({
        version: 1,
        result: {
          status: "completed",
          execution: { ok: true, value: { ok: false, error: { message: "Read refused" } } },
        },
      }),
    );
    await expect(readHomeSuggestions(client, "plg_suggestions")).rejects.toThrow(
      "did not complete",
    );
    call.mockResolvedValueOnce(rpcSuccess({ version: 1, result: { status: "unknown" } }));
    await expect(dismissHomeSetup(client, "plg_suggestions")).rejects.toThrow("outcome is unknown");
    expect(call).toHaveBeenCalledTimes(2);
  } finally {
    host.dispose();
  }
});
