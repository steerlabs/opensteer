import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { appSdkBootstrapSnippet } from "./appSdk.js";

interface PageRpc {
  readonly method: string;
  readonly params: { readonly name: string; readonly input: Record<string, unknown> };
  readonly idempotencyKey?: string;
  readonly idempotencyStep?: string;
}

function page(
  answer: (call: PageRpc) => unknown,
  options: { available?: boolean; EventSource?: unknown } = {},
) {
  const body = vi.fn(answer);
  const fetch = vi.fn(async (url: string, request: { body?: string }) => ({
    ok: true,
    json: async () =>
      url.endsWith("/info")
        ? { available: true, name: "Notes", connectionAvailable: false, theme: "light" }
        : { ok: true, result: { structuredContent: body(JSON.parse(request.body!)), content: [] } },
  }));
  const window = { fetch } as {
    fetch: typeof fetch;
    opensteer: {
      call(
        method: string,
        params?: unknown,
        options?: { idempotencyKey?: string },
      ): Promise<unknown>;
      apps: { list(params?: { query?: string }): Promise<unknown> };
      automations: { list(): Promise<unknown> };
      info(): Promise<unknown>;
      subscribe(kinds: string[], listener: (event: unknown) => void): () => void;
      tasks: {
        list(params: Record<string, unknown>): Promise<unknown>;
        get(taskId: string): Promise<unknown>;
        create(
          input: Record<string, unknown>,
          options?: { idempotencyKey: string },
        ): Promise<unknown>;
        send(
          taskId: string,
          input: { text: string },
          options?: { idempotencyKey: string },
        ): Promise<unknown>;
        update(
          taskId: string,
          input: Record<string, unknown>,
          options?: { idempotencyKey: string },
        ): Promise<unknown>;
        interrupt(taskId: string): Promise<unknown>;
      };
      tabs: {
        list(): Promise<unknown>;
        open(target: Record<string, unknown>): Promise<unknown>;
        close(tabIds: string[]): Promise<unknown>;
        organize(input: unknown): Promise<unknown>;
      };
      requests: { list(): Promise<unknown> };
    };
  };
  runInNewContext(
    appSdkBootstrapSnippet({ available: options.available ?? true, bridgeToken: "token" }),
    {
      window,
      addEventListener() {},
      document: { documentElement: { dataset: { theme: "dark" } } },
      EventSource: options.EventSource,
    },
  );
  return { sdk: window.opensteer, body };
}

const at = "2026-12-06T00:00:00Z";
const task = { id: "task", title: "Notes", status: "idle", pendingRequests: 2, updatedAt: at };
const summary = {
  id: "task",
  title: "Notes",
  status: "idle",
  done: false,
  accessMode: "approval-required",
  folder: null,
  groupId: null,
  icon: null,
  color: "slate",
  pendingRequestCount: 2,
  updatedAt: at,
  createdAt: at,
};

it("returns the page info provided by the bridge", async () => {
  await expect(page(() => null).sdk.info()).resolves.toEqual({
    available: true,
    name: "Notes",
    connectionAvailable: false,
    theme: "light",
  });
  await expect(page(() => null, { available: false }).sdk.info()).resolves.toEqual({
    available: false,
    theme: "dark",
  });
});

it("preserves apps.list and its generic SDK alias over the paginated catalogue", async () => {
  const { sdk, body } = page(({ params: { name, input } }) => {
    expect(name).toBe("opensteer_plugin_list");
    return input["cursor"]
      ? {
          plugins: [{ id: "server", name: "Notes", version: 2, server: { state: "stopped" } }],
          cursor: null,
        }
      : {
          plugins: [
            { id: "static", name: "Board", version: 1 },
            { id: "unbuilt", version: null },
          ],
          cursor: "second",
        };
  });
  const expected = {
    apps: [
      { appId: "static", name: "Board", kind: "html", state: "running", version: 1 },
      { appId: "server", name: "Notes", kind: "server", state: "stopped", version: 2 },
    ],
  };
  await expect(sdk.apps.list({ query: " notes " })).resolves.toEqual(expected);
  expect(body.mock.calls.map(([call]) => call)).toEqual([
    {
      method: "home.tools.call",
      params: { name: "opensteer_plugin_list", input: { hasPage: true, query: "notes" } },
    },
    {
      method: "home.tools.call",
      params: {
        name: "opensteer_plugin_list",
        input: { hasPage: true, query: "notes", cursor: "second" },
      },
    },
  ]);
  await expect(sdk.call("apps.list", { query: "notes" })).resolves.toEqual(expected);
});

it("uses Home tools for typed reads and returns the page summaries", async () => {
  const { sdk, body } = page(({ method, params: { name } }) => {
    expect(method).toBe("home.tools.call");
    switch (name) {
      case "opensteer_task_list":
        return { tasks: [task], nextCursor: null };
      case "opensteer_task_read":
        return {
          task,
          items: [
            { type: "tool", itemId: "hidden" },
            {
              type: "message",
              itemId: "message",
              author: { kind: "human" },
              text: "Hi",
              createdAt: at,
            },
          ],
        };
      case "opensteer_request_list":
        return {
          requests: [
            {
              id: "request",
              kind: "permission",
              status: "pending",
              originatingTaskId: task.id,
              createdAt: at,
            },
          ],
        };
      case "tab_list":
        return { tabs: [{ tabId: "tab", kind: "plugin", pluginId: "plugin", title: "Board" }] };
      case "opensteer_automation_list":
        return {
          automations: [
            {
              id: "automation",
              name: "Nightly",
              kind: "cron",
              status: "active",
              taskId: task.id,
              createdAt: at,
              updatedAt: at,
              webhookSecret: "private",
            },
          ],
        };
      default:
        throw new Error(name);
    }
  });
  await expect(sdk.tasks.list({ folder: "notes" })).resolves.toEqual({ tasks: [summary] });
  await expect(sdk.tasks.get("task")).resolves.toEqual({
    task: summary,
    messages: [{ id: "message", role: "user", text: "Hi", createdAt: at }],
  });
  await expect(sdk.requests.list()).resolves.toEqual({
    requests: [
      {
        id: "request",
        threadId: "task",
        kind: "permission",
        status: "pending",
        title: "permission",
        createdAt: at,
      },
    ],
  });
  await expect(sdk.tabs.list()).resolves.toEqual({
    tabs: [{ tabId: "tab", kind: "plugin", appId: "plugin", groupId: null, title: "Board" }],
    groups: [],
  });
  await expect(sdk.automations.list()).resolves.toEqual({
    automations: [
      {
        id: "automation",
        name: "Nightly",
        kind: "cron",
        status: "active",
        anchorThreadId: "task",
        createdAt: at,
        updatedAt: at,
      },
    ],
  });
  expect(body.mock.calls.map(([call]) => call.params.input)).toEqual([
    { limit: 50, done: false, folder: "notes" },
    { taskId: "task", limit: 50 },
    { limit: 50, status: "pending" },
    {},
    { limit: 50 },
  ]);
});

it("routes typed writes through the Home and reuses each command's retry identity", async () => {
  const receipt = { status: "pending", requestId: "request" };
  const { sdk, body } = page(({ method, params: { name, input } }) => {
    expect(method).toBe("home.tools.call");
    switch (name) {
      case "opensteer_task_create":
        return { threadId: "task" };
      case "opensteer_task_read":
        return { task, items: [] };
      case "opensteer_task_interrupt":
        return { interruptedRunId: "run" };
      case "opensteer_command":
        return (input["command"] as { type: string }).type === "thread.sendMessage"
          ? receipt
          : { status: "done" };
      default:
        throw new Error(name);
    }
  });
  const retry = { idempotencyKey: "retry" };
  await expect(sdk.tasks.create({ message: "Start", folder: "notes" }, retry)).resolves.toEqual({
    task: summary,
  });
  body.mockClear();
  await expect(sdk.tasks.send("task", { text: "Go" }, retry)).resolves.toEqual(receipt);
  expect(body).toHaveBeenCalledExactlyOnceWith({
    method: "home.tools.call",
    params: {
      name: "opensteer_command",
      input: {
        command: {
          type: "thread.sendMessage",
          threadId: "task",
          delivery: "queue",
          content: [{ type: "text", text: "Go" }],
        },
      },
    },
    idempotencyKey: "retry",
    idempotencyStep: "thread.sendMessage",
  });
  body.mockClear();
  for (let attempt = 0; attempt < 2; attempt++)
    await expect(
      sdk.tasks.update("task", { title: "Updated", done: false, groupId: null }, retry),
    ).resolves.toEqual({ task: summary });
  const [rename, done, group, read, renameRetry, doneRetry] = body.mock.calls.map(([call]) => call);
  expect(rename?.params.input).toEqual({
    command: { type: "thread.rename", threadId: "task", title: "Updated" },
  });
  expect(done?.params.input).toEqual({
    command: { type: "thread.done.set", threadId: "task", done: false },
  });
  expect(group?.params.input).toEqual({
    command: { type: "thread.group.set", threadId: "task", groupId: null },
  });
  expect(read?.params.name).toBe("opensteer_task_read");
  expect(rename).toMatchObject({ idempotencyKey: "retry", idempotencyStep: "thread.rename" });
  expect(done).toMatchObject({ idempotencyKey: "retry", idempotencyStep: "thread.done.set" });
  expect(renameRetry).toEqual(rename);
  expect(doneRetry).toEqual(done);
  await expect(sdk.tasks.interrupt("task")).resolves.toEqual({ interrupted: true });
  body.mockClear();
  await sdk.tabs.open({ kind: "app", appId: "plugin" });
  await sdk.tabs.close(["tab"]);
  await sdk.tabs.organize({ items: [] });
  expect(body.mock.calls.map(([call]) => call.params.input)).toEqual([
    { command: { type: "tab.open", target: { kind: "plugin", pluginId: "plugin" } } },
    { command: { type: "tab.close", tabIds: ["tab"] } },
    { command: { type: "tab.organize", items: [] } },
  ]);
});

it("subscribes only to the union of active event kinds", () => {
  const opened: MockEvents[] = [];
  class MockEvents {
    readonly url: string;
    readonly close = vi.fn();
    listener?: (event: { data: string }) => void;
    constructor(url: string) {
      this.url = url;
      opened.push(this);
    }
    addEventListener(type: string, listener: NonNullable<MockEvents["listener"]>) {
      expect(type).toBe("changed");
      this.listener = listener;
    }
  }
  const { sdk } = page(() => null, { EventSource: MockEvents });
  const apps = vi.fn();
  const kv = vi.fn();
  const offApps = sdk.subscribe(["apps"], apps);
  const offKv = sdk.subscribe(["kv"], kv);
  expect(opened.map(({ url }) => url)).toEqual([
    "/__opensteer/api/events?kinds=apps&token=token",
    "/__opensteer/api/events?kinds=apps%2Ckv&token=token",
  ]);
  expect(opened[0]?.close).toHaveBeenCalledTimes(1);
  opened[1]?.listener?.({ data: JSON.stringify({ kinds: ["kv"], at }) });
  expect(apps).not.toHaveBeenCalled();
  expect(kv).toHaveBeenCalledExactlyOnceWith({ kinds: ["kv"], at });
  offApps();
  expect(opened[2]?.url).toBe("/__opensteer/api/events?kinds=kv&token=token");
  offKv();
  expect(opened[2]?.close).toHaveBeenCalledTimes(1);
});
