import { AppIdSchema, createId, OpensteerError } from "@opensteer/core";
import { AgentConnectionStore, PluginRegistryStore } from "@opensteer/database";
import { RealtimeHub } from "@opensteer/orchestration";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionCaller } from "../mcp/agent-caller.js";
import { AppBridgeService, type AppBridgeServiceOptions } from "./app-bridge.js";

const userId = createId("user");
const appId = AppIdSchema.parse("app_00000000-0000-4000-8000-000000000001");
const connectionId = "mcn_00000000-0000-4000-8000-000000000001";
const taskId = createId("thread");
const automationId = createId("trigger");

function fixture() {
  let binding = false;
  const items = new Map<string, { key: string; value: unknown; updatedAt: Date }>();
  const revoked = new Set<(id: typeof appId) => void>();
  const at = new Date().toISOString();
  const extraTask = {
    id: taskId,
    title: "Notes",
    listed: true,
    accessMode: "approval-required",
    status: "idle",
    createdAt: at,
    updatedAt: at,
    doneAt: null,
    pendingRequests: 2,
    parentTaskId: null,
    purpose: "task",
    aiAccountId: createId("harnessInstance"),
    modelSelection: { providerId: "openai", modelId: "fixture", options: {} },
    inputQueuePaused: false,
  };
  const readTask = vi.fn(async () => ({
    task: extraTask,
    items: [],
    recentRuns: [],
    recentPlaces: [],
    hasMore: false,
    nextCursor: null,
  }));
  vi.spyOn(PluginRegistryStore.prototype, "get").mockResolvedValue({
    name: "Notes",
    activeVersion: 2,
    latestVersion: 2,
    originConnectionId: null,
  } as Awaited<ReturnType<PluginRegistryStore["get"]>>);
  vi.spyOn(AgentConnectionStore.prototype, "pluginBinding").mockImplementation(async () =>
    binding ? { id: connectionId } : undefined,
  );
  const caller: ConnectionCaller = {
    key: `connection:${connectionId}`,
    kind: "connection",
    connectionId,
    userId,
    accessMode: "approval-required",
    grant: { scope: "everything" },
    grantRevision: 1,
  };
  const realtime = new RealtimeHub();
  const agentTools = {
    pluginCaller: vi.fn(async () => caller),
    listInternalTools: vi.fn(async () => []),
    callInternalTool: vi.fn(async (_caller, _refresh, name: string, input?: unknown) => {
      switch (name) {
        case "opensteer_task_read":
          return readTask();
        case "opensteer_task_list":
          return {
            tasks: [{ ...extraTask, delegationId: null, taskStatus: null }],
            hasMore: false,
            nextCursor: null,
          };
        case "opensteer_request_list":
          return { requests: [], window: { hasMore: false, nextCursor: null } };
        case "tab_list":
          return { tabs: [], groups: [], nextCursor: null };
        case "opensteer_plugin_list":
          // Two pages: the first names where the second starts.
          if (!(input as { cursor?: string } | undefined)?.cursor)
            return {
              local: [],
              cursor: "second",
              plugins: [
                {
                  id: "app_first-page",
                  name: "Board",
                  slug: null,
                  version: 1,
                  hasPage: true,
                  server: null,
                  versions: [{ version: 1, active: true }],
                  versionCount: 1,
                  requirements: {},
                  access: "all",
                  links: [],
                  status: "active",
                },
              ],
            };
          return {
            local: [],
            cursor: null,
            plugins: [
              {
                id: appId,
                name: "Notes",
                slug: null,
                version: 2,
                hasPage: true,
                server: null,
                versions: [{ version: 2, active: true }],
                versionCount: 1,
                requirements: {},
                access: "all",
                links: [],
                status: "active",
                folder: "/private",
                computerId: createId("runner"),
                taskId,
                updatedAt: at,
              },
            ],
          };
        case "opensteer_automation_list":
          return {
            automations: [
              {
                id: automationId,
                name: "Reminder",
                script: "secret",
                webhookRouteKey: "secret",
                kind: "webhook",
                status: "active",
                createdAt: at,
                updatedAt: at,
                createdBy: userId,
                currentRevisionId: createId("triggerRevision"),
                nextFireAt: null,
                pauseReason: null,
                taskId,
                taskTitle: "Notes",
                createdByTaskId: null,
                latestOccurrence: null,
                source: { kind: "webhook" },
                watch: null,
              },
            ],
          };
        default:
          return { status: "pending", requestId: createId("request") };
      }
    }),
    callInternalToolResult: vi.fn(async () => ({ content: [] })),
  };
  const store = { database: {} } as AppBridgeServiceOptions["store"];
  const service = new AppBridgeService({
    store,
    agentTools,
    realtime,
    apps: {
      kvGet: async (_user, _app, key) => items.get(key) ?? null,
      kvList: async () => [...items.values()],
      kvSet: async (_user, _app, key, value) => {
        const stored = { key, value, updatedAt: new Date() };
        items.set(key, stored);
        return stored;
      },
      kvDelete: async (_user, _app, key) => items.delete(key),
      onBridgeRevoked: (callback) => {
        revoked.add(callback);
        return () => revoked.delete(callback);
      },
    },
    activeRunIdForThread: async () => createId("run"),
  });
  return {
    service,
    caller,
    agentTools,
    readTask,
    extraTask,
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
        { calledVersion },
      ),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("the plugin page bridge", () => {
  it("offers private KV without a connection and keeps unbound Home calls unavailable", async () => {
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
    await expect(f.rpc("tasks.list")).rejects.toMatchObject({ code: "not_found" });
    expect(await f.rpc("tools.list")).toEqual({ tools: [] });
    await expect(
      f.rpc("tools.call", { name: "opensteer_state", input: { area: "settings" } }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(f.agentTools.callInternalToolResult).not.toHaveBeenCalled();
    await expect(f.rpc("kv.get", { key: "draft" }, 1)).rejects.toMatchObject({
      reason: "app-version-changed",
    });
  });

  it("calls tools as the internal principal and projects old read DTOs without secrets", async () => {
    const f = fixture();
    f.enable();
    expect(await f.service.info(userId, appId, "light", 2)).toMatchObject({
      connectionAvailable: true,
    });
    expect(await f.rpc("tools.list")).toEqual({ tools: [] });
    expect(f.agentTools.listInternalTools).toHaveBeenCalledWith(f.caller);
    await f.rpc("tools.call", { name: "opensteer_state", input: { area: "requests" } });
    expect(f.agentTools.callInternalToolResult).toHaveBeenCalledWith(
      f.caller,
      expect.any(Function),
      "opensteer_state",
      { area: "requests" },
      { operationKey: "request-1" },
    );
    expect(await f.rpc("tasks.list", { folder: "notes" })).toMatchObject({
      tasks: [{ id: taskId, pendingRequestCount: 2 }],
    });
    expect(f.agentTools.callInternalTool).toHaveBeenCalledWith(
      f.caller,
      expect.any(Function),
      "opensteer_task_list",
      { limit: 50, done: false, folder: "notes" },
      { operationKey: "request-1" },
    );
    expect(await f.rpc("tasks.get", { taskId })).toMatchObject({
      task: { id: taskId },
      messages: [],
    });
    // Every page of the plugin list, in the SDK's one answer.
    expect(await f.rpc("apps.list")).toEqual({
      apps: [
        { appId: "app_first-page", name: "Board", kind: "html", version: 1, state: "running" },
        { appId, name: "Notes", kind: "html", version: 2, state: "running" },
      ],
    });
    // An app is a plugin with a page: the bridge lists only those.
    expect(f.agentTools.callInternalTool).toHaveBeenCalledWith(
      f.caller,
      expect.any(Function),
      "opensteer_plugin_list",
      { hasPage: true },
      { operationKey: "request-1" },
    );
    expect(f.agentTools.callInternalTool).toHaveBeenCalledWith(
      f.caller,
      expect.any(Function),
      "opensteer_plugin_list",
      { hasPage: true, cursor: "second" },
      { operationKey: "request-1" },
    );
    expect(await f.rpc("automations.list")).toMatchObject({ automations: [{ id: automationId }] });
    expect(JSON.stringify(await f.rpc("automations.list"))).not.toContain("secret");
  });

  it("uses the command door for legacy writes and preserves draft-only sending to elevated tasks", async () => {
    const f = fixture();
    f.enable();
    const receipt = await f.rpc("tasks.send", { taskId, text: "Send this" });
    expect(receipt).toMatchObject({ status: "pending" });
    expect(f.agentTools.callInternalTool).toHaveBeenLastCalledWith(
      f.caller,
      expect.any(Function),
      "opensteer_command",
      {
        command: {
          type: "thread.sendMessage",
          threadId: taskId,
          delivery: "queue",
          content: [{ type: "text", text: "Send this" }],
          idempotencyKey: expect.any(String),
        },
      },
      { operationKey: "thread.sendMessage:request-1" },
    );
    expect(await f.rpc("tasks.update", { taskId, title: "New title" })).toMatchObject({
      status: "pending",
    });
    expect(await f.rpc("tasks.interrupt", { taskId })).toMatchObject({ status: "pending" });
    await expect(
      f.rpc("tasks.create", { message: "Start", folder: "../private" }),
    ).rejects.toMatchObject({ code: "bad_request" });
    f.readTask.mockResolvedValueOnce({
      ...(await f.readTask()),
      task: { ...f.extraTask, accessMode: "full-access" },
    });
    await expect(f.rpc("tasks.send", { taskId, text: "Try" })).rejects.toMatchObject({
      reason: "task-requires-person-send",
    });
    for (const method of ["tasks.send", "tasks.update", "tasks.interrupt"]) {
      f.readTask.mockResolvedValueOnce({
        ...(await f.readTask()),
        task: { ...f.extraTask, listed: false },
      });
      const params =
        method === "tasks.send"
          ? { taskId, text: "Try" }
          : method === "tasks.update"
            ? { taskId, title: "Try" }
            : { taskId };
      await expect(f.rpc(method, params)).rejects.toMatchObject({ code: "not_found" });
    }
  });

  it("coalesces plugin-local KV changes, closes on teardown, and enforces the write rate", async () => {
    const f = fixture();
    const signal = new AbortController();
    const write = vi.fn();
    const end = vi.fn();
    await f.service.openEvents({
      userId,
      appId,
      sessionId: createId("authSession"),
      calledVersion: 2,
      signal: signal.signal,
      write,
      end,
    });
    expect(write).toHaveBeenCalledWith(": connected\n\n");
    for (let i = 0; i < 30; i++) await f.rpc("kv.set", { key: "counter", value: i });
    await expect(f.rpc("kv.set", { key: "other", value: "over limit" })).rejects.toMatchObject({
      code: "resource_exhausted",
    });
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
        signal: signal.signal,
        write,
        end,
      }),
    ).rejects.toMatchObject({ reason: "app-version-changed" });
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("reports loss of the page principal using the same unavailable result", async () => {
    const f = fixture();
    f.enable();
    f.agentTools.pluginCaller.mockRejectedValueOnce(
      new OpensteerError({ code: "forbidden", message: "Lineage ended" }),
    );
    await expect(f.rpc("tasks.list")).rejects.toMatchObject({
      code: "not_found",
      message: "That item is unavailable.",
    });
  });
});
