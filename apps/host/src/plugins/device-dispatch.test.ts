import { randomUUID } from "node:crypto";
import { expect, it, vi, type TestContext } from "vitest";
import { PluginService, type PluginServiceOptions } from "./plugin-service.js";
import { localNamespace, localToolPath } from "./provider-names.js";
import { executionResultBytes, jsonBytes, pluginResultTooLarge } from "./engine-protocol.js";

const caller = { caller: "agent", mode: "automatic" } as const;
const asking = { ...caller, mode: "ask" } as const;
const app = "app_device_calendar";
const server = "app_server_notes";
const path = (id: string, tool = "read") => localToolPath(localNamespace("test", id), tool);

function fixture(t: TestContext, options: Partial<PluginServiceOptions> = {}) {
  const service = new PluginService({
    processEntry: new URL("file:///no-engine.js"),
    databaseUrl: "postgres://unused.invalid/unused",
    dataDirectory: "/unused",
    owner: "personal",
    credentialKey: new Uint8Array(32),
    origin: "https://fixture.invalid",
    authorize: async () => ({ allowed: true }),
    providers: async () =>
      [app, server].map((id) => ({
        id,
        name: "Test",
        slug: localNamespace("test", id),
        version: "dpl_test",
        tools: ["read", "write"].map((name) => ({
          name,
          description: "Test",
          inputSchema: { type: "object" },
          readOnly: name === "read",
        })),
      })),
    providerCall: async (input) => ({ kind: "value", value: input.plugin }),
    ...options,
  });
  t.onTestFinished(async () => {
    expect(service.state()).toMatchObject({ status: "stopped", generation: 0 });
    await service.close();
  });
  return service;
}

it("discovers, resolves, calls and rechecks both kinds of device without an engine", async (t) => {
  const service = fixture(t);
  const paths = [path(app), path(server)];
  expect(await service.resolveTools({ paths }, caller)).toMatchObject([
    { plugin: app },
    { plugin: server },
  ]);
  expect(await service.describe({ paths }, caller)).toMatchObject({
    items: paths.map((path) => ({ path })),
  });
  expect(
    await service.search({ namespace: localNamespace("test", app), query: "read" }, caller),
  ).toMatchObject({ items: [{ path: path(app) }] });
  const result = await service.call(
    { calls: paths.map((path) => ({ path, input: {} })), executionId: randomUUID() },
    caller,
  );
  expect(result).toMatchObject({
    state: "completed",
    result: {
      execution: {
        value: [
          { ok: true, value: app },
          { ok: true, value: server },
        ],
      },
    },
  });
  expect(result.targets).toHaveLength(2);
  expect(await service.request("resultAccess", { targets: result.targets! }, caller)).toBe(true);
});

it("refuses writes outside a grant before dispatch", async (t) => {
  const call = vi.fn<NonNullable<PluginServiceOptions["providerCall"]>>();
  const service = fixture(t, {
    authorize: async () => ({ allowed: true, grants: { [app]: "read-only" } }),
    providerCall: call,
  });
  const result = await service.call({ calls: { path: path(app, "write"), input: {} } }, asking);
  expect(result.result?.execution?.value).toMatchObject({
    ok: false,
    error: { code: "access_denied" },
  });
  expect(call).not.toHaveBeenCalled();
});

it("reviews a write once, then resumes the device's own question", async (t) => {
  const call = vi.fn<NonNullable<PluginServiceOptions["providerCall"]>>(
    async (_, signal, elicit) => {
      const response = await elicit(
        { mode: "form", message: "Continue?", requestedSchema: { type: "object", properties: {} } },
        signal,
      );
      return { kind: "value", value: response.action };
    },
  );
  const service = fixture(t, { providerCall: call });
  const execution = randomUUID();
  const pending = await service.call(
    { calls: { path: path(server, "write"), input: { title: "Save" } }, executionId: execution },
    asking,
  );
  expect(pending).toMatchObject({
    state: "waiting",
    interaction: {
      status: "approval-required",
      invocation: { app: server, tool: "write", input: { title: "Save" } },
    },
  });
  expect(call).not.toHaveBeenCalled();
  await service.answer({ execution, response: { action: "accept" } }, asking);
  expect(await service.resume({ execution }, asking)).toMatchObject({
    state: "waiting",
    interaction: { status: "input-required" },
  });
  await service.answer({ execution, response: { action: "accept" } }, asking);
  expect(await service.resume({ execution }, asking)).toMatchObject({
    state: "completed",
    result: { execution: { value: { ok: true, value: "accept" } } },
  });
  expect(call).toHaveBeenCalledTimes(1);
});

it("ends an execution whose resume was cancelled, since its answer is used up", async (t) => {
  const answered = Promise.withResolvers<void>();
  const service = fixture(t, {
    providerCall: async (_, signal, elicit) => {
      await elicit(
        { mode: "form", message: "Continue?", requestedSchema: { type: "object", properties: {} } },
        signal,
      );
      answered.resolve();
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    },
  });
  const execution = randomUUID();
  await service.call({ calls: { path: path(app), input: {} }, executionId: execution }, caller);
  await service.answer({ execution, response: { action: "accept" } }, caller);
  const cancelled = new AbortController();
  const resumed = service.resume({ execution }, caller, cancelled.signal);
  await answered.promise;
  cancelled.abort(new Error("The agent let go of the call"));
  await expect(resumed).rejects.toThrow();
  await vi.waitFor(() => expect(service.listExecutions()).toEqual([]));
});

it("aborts and drains the device transport when stopped", async (t) => {
  const started = Promise.withResolvers<void>();
  const stopped = vi.fn();
  const service = fixture(t, {
    providerCall: async (_, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            stopped();
            reject(signal.reason);
          },
          { once: true },
        );
        started.resolve();
      }),
  });
  const id = randomUUID();
  const result = service
    .call({ calls: { path: path(app), input: {} }, executionId: id }, caller)
    .catch(() => null);
  await started.promise;
  expect(await service.stopExecution(id, caller, true)).toMatchObject({
    state: "cancelled",
    drained: true,
  });
  expect(stopped).toHaveBeenCalledOnce();
  await result;
  expect(service.listExecutions()).toEqual([]);
});

it("interrupts oversized answers without persisting them", async (t) => {
  const service = fixture(t, {
    providerCall: async () => ({ kind: "value", value: "x".repeat(executionResultBytes) }),
  });
  const calls = { path: path(app), input: {} };
  const whole = await service.call({ calls }, caller);
  expect(whole).toMatchObject({ state: "interrupted", reason: pluginResultTooLarge });
  expect(whole.result).toBeUndefined();
  // An agent reads the answer itself, so it gets the start and is told that it is one.
  const result = await service.call({ calls, preview: true }, caller);
  expect(result).toMatchObject({
    state: "completed",
    result: { execution: { value: { ok: true, value: { bytes: executionResultBytes + 2 } } } },
  });
  expect(jsonBytes(result.result)).toBeLessThan(executionResultBytes / 4);
});

it("resolves a packaged server's part of a shared namespace in Home", async (t) => {
  const service = fixture(t, {
    providers: async () => [
      {
        id: server,
        name: "Notes",
        slug: "notes",
        version: "dpl_local",
        componentOf: "app_notes",
        tools: [
          {
            name: "read",
            description: "Read notes",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ],
      },
    ],
  });
  const path = "tools.notes.read";
  const [resolved] = await service.resolveTools({ paths: [path] }, caller);
  expect(resolved).toMatchObject({ plugin: server, tool: "read", readOnly: true });
  expect(await service.call({ calls: { path, input: {} } }, caller)).toMatchObject({
    state: "completed",
    targets: [{ plugin: server, version: resolved!.version, tool: "read", write: false }],
    result: { execution: { value: { ok: true, value: server } } },
  });
});

it("reads a result after an update for as long as its tool is the same", async (t) => {
  let description = "Read notes";
  let version = "dpl_one";
  const service = fixture(t, {
    providers: async () => [
      {
        id: server,
        name: "Notes",
        slug: localNamespace("test", server),
        version,
        tools: [{ name: "read", description, inputSchema: { type: "object" }, readOnly: true }],
      },
    ],
  });
  const { targets } = await service.call({ calls: { path: path(server), input: {} } }, caller);
  const readable = () => service.request("resultAccess", { targets: targets! }, caller);
  version = "dpl_two";
  expect(await readable()).toBe(true);
  description = "Read every note";
  expect(await readable()).toBe(false);
});

it("asks the person anew about a write whose tool changed while they were asked", async (t) => {
  const write = { name: "write", description: "Saves", inputSchema: { type: "object" } };
  let tool = write;
  let version = 1;
  const call = vi.fn<NonNullable<PluginServiceOptions["providerCall"]>>(async () => ({
    kind: "value",
    value: "saved",
  }));
  const service = fixture(t, {
    providers: async () => [
      {
        id: server,
        name: "Notes",
        slug: localNamespace("test", server),
        version: `dpl_${version}`,
        tools: [tool],
      },
    ],
    providerCall: call,
  });
  const answered = async (between: () => void) => {
    const execution = randomUUID();
    const calls = { path: path(server, "write"), input: {} };
    await service.call({ calls, executionId: execution }, asking);
    between();
    await service.answer({ execution, response: { action: "accept" } }, asking);
    return JSON.stringify(await service.resume({ execution }, asking));
  };
  // Only the version is another one: what the person allowed is done.
  expect(await answered(() => (version += 1))).toContain('"saved"');
  expect(call).toHaveBeenCalledOnce();
  const changed = await answered(() => {
    version += 1;
    tool = { ...write, description: "Saves and shares" };
  });
  expect(changed).toContain("This tool changed after the person was asked about the call");
  expect(call).toHaveBeenCalledOnce();
});

it("keeps the direct MCP allowance for attachments", async (t) => {
  const data = "A".repeat(executionResultBytes);
  const service = fixture(t, {
    providerCall: async () => ({
      kind: "mcp",
      result: { content: [{ type: "image", data, mimeType: "image/png" }] },
    }),
  });
  const result = await service.call({ calls: { path: path(app), input: {} } }, caller);
  expect(result.result).toMatchObject({
    hostPresentation: "mcp",
    execution: { value: { ok: true, mcp: { content: [{ data }] } } },
  });
});
