import { rpcSuccess } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import type { HostClient } from "./client.js";
import {
  buildHomeStarters,
  dismissHomeSetup,
  dismissHomeSuggestion,
  homeSetupStarter,
  unfinishedHomeSetupStarter,
  homeSuggestionsKey,
  parseHomeSuggestions,
  readHomeSuggestions,
  suggestionsPluginId,
  suggestionsPluginOn,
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
  // Begun and not finished: the way back to it stays, before anything else.
  expect(buildHomeStarters({ setup: "started", items }, { nowMs })).toEqual([
    unfinishedHomeSetupStarter,
    suggestion,
    { ...suggestion, id: "second" },
  ]);
  expect(unfinishedHomeSetupStarter).toMatchObject({
    id: homeSetupStarter.id,
    title: "Finish setting up Opensteer",
  });
  expect(buildHomeStarters({ setup: "dismissed", items }, { nowMs, maxItems: 1 })).toEqual([
    suggestion,
  ]);
});

it("finds the plugin by the ID the Home recorded without waking the engine and reads its reads and writes alike", async () => {
  expect(suggestionsPluginId(new MockHostClient().getSnapshot())).toBeNull();
  const host = new MockHostClient({ suggestions: { items: [suggestion] } });
  try {
    const rpc = host.rpc;
    const list = vi.fn(rpc["plugins.installed.list"]);
    const call = vi.fn(rpc["plugins.call"]);
    const client = { rpc: { ...rpc, "plugins.installed.list": list, "plugins.call": call } };
    const { signal } = new AbortController();
    const pluginId = suggestionsPluginId(host.getSnapshot());
    expect(host.getSnapshot().personalSettings?.defaultPlugins).toEqual({
      [homeSuggestionsKey]: "plg_suggestions",
    });
    if (!pluginId) throw new Error("Missing fixture plugin");
    expect(await suggestionsPluginOn(client, pluginId, signal)).toBe(true);
    expect(list).toHaveBeenCalledWith({ pluginId }, { signal });
    expect(host.enginePlugins.engine.status).toBe("idle");
    expect(unwrapRpcResult(await list({ pluginId: "plg_other" })).plugins).toEqual([]);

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
    plugin.rule = { decision: "refuse", tools: { kind: "all" } };
    expect(await suggestionsPluginOn(client, pluginId)).toBe(false);
    plugin.rule = { decision: "allow", tools: { kind: "all" } };
    plugin.activeVersion = null;
    expect(await suggestionsPluginOn(client, pluginId)).toBe(false);
  } finally {
    host.dispose();
  }
});

it("rejects a refused, failed or unknown call with its reason", async () => {
  const call = vi.fn<HostClient["rpc"]["plugins.call"]>();
  const host = new MockHostClient();
  const client = { rpc: { ...host.rpc, "plugins.call": call } };
  try {
    call.mockResolvedValueOnce(
      rpcSuccess({
        version: 1,
        result: { status: "refused", code: "bad_request", reason: "Read refused" },
      }),
    );
    await expect(readHomeSuggestions(client, "plg_suggestions")).rejects.toThrow("Read refused");
    call.mockResolvedValueOnce(
      rpcSuccess({ version: 1, result: { status: "failed", reason: "Read failed" } }),
    );
    await expect(readHomeSuggestions(client, "plg_suggestions")).rejects.toThrow("Read failed");
    call.mockResolvedValueOnce(
      rpcSuccess({
        version: 1,
        result: { status: "unknown", reason: "It may have taken effect." },
      }),
    );
    await expect(dismissHomeSetup(client, "plg_suggestions")).rejects.toThrow(
      "It may have taken effect.",
    );
    expect(call).toHaveBeenCalledTimes(3);
  } finally {
    host.dispose();
  }
});
