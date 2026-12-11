import { AgentConnectionIdSchema, AppIdSchema, createId, OpensteerError } from "@opensteer/core";
import { AgentConnectionStore, PluginStore } from "@opensteer/database";
import { RealtimeHub } from "@opensteer/orchestration";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionCaller } from "../mcp/agent-caller.js";
import { AppBridgeService, type AppBridgeServiceOptions } from "./plugin-bridge.js";

const userId = createId("user");
const appId = AppIdSchema.parse("app_00000000-0000-4000-8000-000000000001");
const connectionId = AgentConnectionIdSchema.parse("mcn_00000000-0000-4000-8000-000000000001");
const toolInput = { name: "opensteer_state", input: { area: "requests" } };

function fixture(grant: ConnectionCaller["grant"] = { scope: "everything" }) {
  let binding = false;
  const items = new Map<string, { key: string; value: unknown; updatedAt: Date }>();
  const revoked = new Set<(id: typeof appId) => void>();
  vi.spyOn(PluginStore.prototype, "get").mockResolvedValue({
    name: "Notes",
    activeVersion: 2,
    latestVersion: 2,
    activationGeneration: 3,
    originConnectionId: null,
  } as Awaited<ReturnType<PluginStore["get"]>>);
  vi.spyOn(AgentConnectionStore.prototype, "pluginBinding").mockImplementation(async () =>
    binding ? { id: connectionId } : undefined,
  );
  const caller: ConnectionCaller = {
    key: `connection:${connectionId}`,
    kind: "connection",
    connectionId,
    userId,
    accessMode: "approval-required",
    grant,
    grantRevision: 1,
  };
  const realtime = new RealtimeHub();
  const agentTools = {
    pluginCaller: vi.fn(async () => caller),
    listInternalTools: vi.fn(async () => []),
    callInternalToolResult: vi.fn<AppBridgeServiceOptions["agentTools"]["callInternalToolResult"]>(
      async () => ({ structuredContent: { requests: [] }, content: [] }),
    ),
  };
  const callTool = vi.fn<NonNullable<AppBridgeServiceOptions["ownerTools"]>["callTool"]>(
    async () => ({ version: 2, result: { status: "completed", value: { greeting: "Hello" } } }),
  );
  const store = { database: {} } as AppBridgeServiceOptions["store"];
  const dataListeners = new Map<string, Set<() => void>>();
  const service = new AppBridgeService({
    pluginData: {
      observe: (pluginId, listener) => {
        const listeners = dataListeners.get(pluginId) ?? new Set();
        listeners.add(listener);
        dataListeners.set(pluginId, listeners);
        return () => listeners.delete(listener);
      },
    },
    store,
    agentTools,
    ownerTools: { callTool },
    realtime,
    kv: {
      kvGet: async (_user, _app, key) => items.get(key) ?? null,
      kvList: async () => [...items.values()],
      kvSet: async (_user, _app, key, value) => {
        const stored = { key, value, updatedAt: new Date() };
        items.set(key, stored);
        return stored;
      },
      kvDelete: async (_user, _app, key) => items.delete(key),
    },
    onRevoked: (callback) => {
      revoked.add(callback);
      return () => revoked.delete(callback);
    },
  });
  return {
    service,
    caller,
    agentTools,
    callTool,
    realtime,
    dataListeners,
    dataChanged: (pluginId: string) => {
      for (const listener of dataListeners.get(pluginId) ?? []) listener();
    },
    enable: () => {
      binding = true;
    },
    disconnect: () => {
      binding = false;
      for (const end of revoked) end(appId);
    },
    rpc: (method: string, params?: Record<string, unknown>, calledVersion = 2) =>
      service.rpc(
        userId,
        appId,
        { method, params, idempotencyKey: "request-1" },
        { calledVersion, generation: 3 },
      ),
    openEvents: async (kinds?: string) => {
      const controller = new AbortController();
      const write = vi.fn();
      const end = vi.fn();
      const sessionId = createId("authSession");
      await service.openEvents({
        userId,
        appId,
        sessionId,
        calledVersion: 2,
        ...(kinds ? { kinds } : {}),
        signal: controller.signal,
        write,
        end,
      });
      return { controller, sessionId, write, end };
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the plugin page bridge", () => {
  it("offers storage and own tools without a connection and pins the own tool identity", async () => {
    const f = fixture();
    expect(await f.service.info(userId, appId, "dark", 2)).toMatchObject({
      connectionAvailable: false,
      appId,
      version: 2,
      theme: "dark",
    });
    expect(await f.rpc("kv.set", { key: "draft", value: 1 })).toMatchObject({
      entry: { value: 1 },
    });
    expect(await f.rpc("kv.get", { key: "draft" })).toMatchObject({
      entry: { key: "draft", value: 1 },
    });
    expect(await f.rpc("kv.list")).toMatchObject({ entries: [{ key: "draft" }] });
    expect(await f.rpc("kv.delete", { key: "draft" })).toEqual({ deleted: true });
    // The page gets the result the owner's plugins.call answers.
    expect(await f.rpc("tools.call", { name: "greet", input: { name: "Ada" } })).toEqual({
      status: "completed",
      value: { greeting: "Hello" },
    });
    expect(f.callTool).toHaveBeenCalledExactlyOnceWith(
      userId,
      {
        pluginId: appId,
        version: 2,
        tool: "greet",
        input: { name: "Ada" },
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
      undefined,
      3,
    );
    expect(await f.rpc("home.tools.list")).toEqual({ tools: [] });
    await expect(f.rpc("home.tools.call", toolInput)).rejects.toMatchObject({ code: "not_found" });
    expect(f.agentTools.callInternalToolResult).not.toHaveBeenCalled();
    await expect(
      f.rpc("tools.call", { name: "greet", pluginId: "elsewhere", input: {} }),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(f.rpc("kv.get", { key: "draft" }, 1)).rejects.toMatchObject({
      reason: "app-version-changed",
    });
  });

  it("calls Home tools as the bound connection and requires it on re-admission", async () => {
    const f = fixture();
    f.enable();
    expect(await f.service.info(userId, appId, "light", 2)).toMatchObject({
      connectionAvailable: true,
    });
    expect(await f.rpc("home.tools.list")).toEqual({ tools: [] });
    expect(f.agentTools.listInternalTools).toHaveBeenCalledWith(f.caller);
    await expect(f.rpc("home.tools.call", toolInput)).resolves.toEqual({
      structuredContent: { requests: [] },
      content: [],
    });
    expect(f.agentTools.callInternalToolResult).toHaveBeenCalledExactlyOnceWith(
      f.caller,
      expect.any(Function),
      "opensteer_state",
      { area: "requests" },
      { operationKey: "request-1" },
    );
    const refresh = f.agentTools.callInternalToolResult.mock.calls[0]![1];
    f.disconnect();
    await expect(refresh()).rejects.toMatchObject({ code: "not_found" });
    expect(f.callTool).not.toHaveBeenCalled();
    await expect(f.rpc("tasks.list")).rejects.toMatchObject({ reason: "unknown-method" });
  });

  it("answers own tools while twelve Home calls are in flight", async () => {
    const f = fixture();
    f.enable();
    const result =
      Promise.withResolvers<
        Awaited<ReturnType<AppBridgeServiceOptions["agentTools"]["callInternalToolResult"]>>
      >();
    f.agentTools.callInternalToolResult.mockReturnValue(result.promise);
    const pending = Array.from({ length: 12 }, () => f.rpc("home.tools.call", toolInput));
    await expect(f.rpc("tools.call", { name: "greet", input: {} })).resolves.toEqual({
      status: "completed",
      value: { greeting: "Hello" },
    });
    expect(await f.rpc("kv.get", { key: "draft" })).toEqual({ entry: null });
    expect(f.agentTools.callInternalToolResult).toHaveBeenCalledTimes(pending.length);
    const answer = { structuredContent: { requests: [] }, content: [] };
    result.resolve(answer);
    expect(await Promise.all(pending)).toEqual(pending.map(() => answer));
    expect(await f.rpc("tools.call", { name: "greet", input: {} })).toEqual({
      status: "completed",
      value: { greeting: "Hello" },
    });
  });

  it("keeps the operation key stable for each step of a retried tool call", async () => {
    const f = fixture();
    f.enable();
    for (const idempotencyStep of ["first", "second", "first"]) {
      await f.service.rpc(userId, appId, {
        method: "home.tools.call",
        params: toolInput,
        idempotencyKey: "retry",
        idempotencyStep,
      });
    }
    const [first, second, retry] = f.agentTools.callInternalToolResult.mock.calls.map(
      ([, , , , { operationKey }]) => operationKey,
    );
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(second).not.toBe(first);
    expect(retry).toBe(first);
  });

  it("coalesces plugin-local KV changes and closes on teardown", async () => {
    const f = fixture();
    const { controller, write, end } = await f.openEvents("kv");
    expect(write).toHaveBeenCalledWith(": connected\n\n");
    for (let i = 0; i < 31; i++) await f.rpc("kv.set", { key: "counter", value: i });
    await vi.advanceTimersByTimeAsync(100);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.lastCall?.[0]).toContain('"kinds":["kv"]');
    f.disconnect();
    expect(end).toHaveBeenCalledTimes(1);
    await expect(
      f.service.openEvents({
        userId,
        appId,
        sessionId: createId("authSession"),
        calledVersion: 1,
        signal: controller.signal,
        write,
        end,
      }),
    ).rejects.toMatchObject({ reason: "app-version-changed" });
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("tells the page when its own plugin's data changed, with no connection", async () => {
    const f = fixture();
    const { write, controller } = await f.openEvents("plugin");
    f.dataChanged("other_plugin");
    await vi.advanceTimersByTimeAsync(100);
    expect(write).toHaveBeenCalledTimes(1);
    f.dataChanged(appId);
    f.dataChanged(appId);
    await vi.advanceTimersByTimeAsync(100);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.lastCall?.[0]).toContain('"kinds":["plugin"]');
    controller.abort();
    expect(f.dataListeners.get(appId)?.size).toBe(0);
  });

  it("debounces subscribed, granted plugin revisions without rereading any list", async () => {
    const f = fixture({
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: appId }, access: "read" },
      ],
    });
    f.enable();
    const { write, end, sessionId } = await f.openEvents("apps,tabs,automations");
    const change = (owner: typeof userId, id: string, view = false) => {
      f.realtime.sendToUsers([owner], {
        type: "host.plugins-changed",
        pluginIds: view ? [] : [id],
        viewPluginIds: view ? [id] : [],
      });
    };
    change(userId, "other");
    change(createId("user"), appId);
    f.realtime.wake("1", new Set(["tab:ungranted"]));
    f.realtime.publishTriggersChanged(createId("trigger"));
    await f.rpc("kv.set", { key: "draft", value: "ignored" });
    await vi.advanceTimersByTimeAsync(100);
    expect(write.mock.calls).toEqual([[": connected\n\n"]]);
    expect(f.agentTools.pluginCaller).toHaveBeenCalledTimes(1);
    change(userId, appId);
    change(userId, appId, true);
    await vi.advanceTimersByTimeAsync(100);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.lastCall?.[0]).toContain('"kinds":["apps"]');
    expect(f.agentTools.pluginCaller).toHaveBeenCalledTimes(2);
    expect(f.agentTools.listInternalTools).not.toHaveBeenCalled();
    expect(f.agentTools.callInternalToolResult).not.toHaveBeenCalled();
    f.realtime.closeSession(sessionId);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("reports a revoked plugin connection using the unavailable result", async () => {
    const f = fixture();
    f.enable();
    f.agentTools.pluginCaller.mockRejectedValueOnce(
      new OpensteerError({ code: "forbidden", message: "Lineage ended" }),
    );
    await expect(f.rpc("home.tools.call", toolInput)).rejects.toMatchObject({
      code: "not_found",
      message: "That item is unavailable.",
    });
  });
});
