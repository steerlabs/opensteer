import { createId, DeviceIdSchema, OpensteerError, TabIdSchema } from "@opensteer/core";
import { HttpHostClient, type WebSocketClient } from "@opensteer/client/host";
import { HostDescriptorSchema, knownHostCapabilities } from "@opensteer/deployment-authority";
import { TabStore, type DatabaseSchema } from "@opensteer/database";
import { createStoreFixture, pendingEvent } from "@opensteer/database/test-support/store";
import { startPersonalQueuedRunFixture } from "@opensteer/database/test-support/personal-run";
import { RealtimeHub } from "@opensteer/orchestration";
import type { PersonShowMessage, WorkspaceRequest } from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { HostAuthenticator } from "../identity/auth.js";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer } from "../server.js";
import { hostServerTestDependencies } from "../server/host-server-test-harness.js";
import { CommandTools } from "./handlers/commands.js";
import { agentToolHandlers } from "./handlers/index.js";
import { OpensteerMcpService } from "./opensteer-mcp-service.js";
import { ProductToolHandlers } from "./handlers/product.js";
import type { RunCaller } from "./agent-caller.js";
import { show_to_person } from "@opensteer/agent-tools/tools";

const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);
integration("explicit show_to_person", () => {
  async function setup() {
    const fixture = await createStoreFixture();
    const f = await fixture.startRunFixture("show");
    const realtime = new RealtimeHub();
    const tabs = new TabStore(fixture.database as unknown as Kysely<DatabaseSchema>);
    const tabId = TabIdSchema.parse(`tab_${randomUUID()}`);
    await tabs.open(
      {
        id: tabId,
        kind: "phone",
        computerId: DeviceIdSchema.parse(f.runnerId),
        ownerId: f.userId,
        title: "Phone",
        openedBy: { taskId: f.threadId },
      },
      "phone",
      { kind: "phone", computerId: DeviceIdSchema.parse(f.runnerId) },
    );
    const messages: PersonShowMessage[] = [];
    let devices = 1;
    const product = new ProductToolHandlers({
      deploymentId: f.deploymentId,
      store: fixture.store,
      commands: {} as never,
      threads: {} as never,
      realtime,
      browser: {} as never,
      browserSources: {} as never,
      savedLogins: {} as never,
      deviceAccess: {} as never,
      needAsk: {} as never,
      canRunHarness: () => true,
      assertAccessMode: () => {},
      isEnvironmentConnected: () => true,
      takesWork: () => true,
      execution: {} as never,
      tabs: {
        get: async () => {
          throw new Error("Unexpected tab read");
        },
        authorizeShow: async (claims, id) => {
          if (!(await tabs.get(claims.requestedBy, id)))
            throw new OpensteerError({ code: "not_found", message: "Tab not found." });
        },
      },
      personShow: async (_owner, message) => {
        messages.push(message);
        return devices;
      },
    });
    const caller: RunCaller = {
      kind: "run",
      key: `run:${f.runId}`,
      userId: f.userId,
      thread: f.thread,
      accessMode: f.thread.accessMode,
      claims: {
        aud: "opensteer-run-tools",
        iss: "opensteer-host",
        exp: Math.floor(Date.now() / 1000) + 3600,
        iat: Math.floor(Date.now() / 1000),
        jti: randomUUID(),
        requestedBy: f.userId,
        threadId: f.threadId,
        runId: f.runId,
        environmentId: f.environmentId,
        runnerId: f.runnerId,
        runnerBootId: f.runnerBootId,
        bindingGeneration: f.bindingGeneration,
      },
    };
    return {
      fixture,
      f,
      tabs,
      tabId,
      caller,
      product,
      realtime,
      messages,
      disconnect: () => {
        devices = 0;
      },
    };
  }
  it("delivers the exact tab or task, deduplicates delivery, and refuses a closed tab", async () => {
    const { f, tabs, tabId, caller, product, messages, disconnect } = await setup();
    const call = {
      caller,
      input: show_to_person.input.parse({ target: { tabId } }),
      operationKey: "show-phone",
    };
    expect(await product.show_to_person(call)).toEqual({
      status: "sent-unconfirmed",
      connectedDevices: 1,
      next: "Sent. Display is unconfirmed.",
    });
    expect(await product.show_to_person(call)).toEqual({
      status: "already-requested",
    });
    expect(messages).toEqual([
      { type: "host.show", threadId: f.threadId, runId: f.runId, target: { tabId } },
    ]);
    disconnect();
    expect(
      await product.show_to_person({
        caller,
        input: { target: { taskId: f.threadId } },
        operationKey: "task",
      }),
    ).toEqual({
      status: "no-device-connected",
      connectedDevices: 0,
      next: "No device is following this task.",
    });
    expect(messages[1]?.target).toEqual({ taskId: f.threadId });
    await tabs.close(f.userId, [tabId], "close");
    await expect(product.show_to_person({ ...call, operationKey: "closed" })).rejects.toMatchObject(
      {
        code: "not_found",
      },
    );
    expect(messages).toHaveLength(2);
    expect(show_to_person.input.safeParse({ target: { current: true } }).success).toBe(false);
    expect(show_to_person.input.safeParse({ target: { runId: f.runId } }).success).toBe(false);
  });

  /** Exercise MCP schema projection, caller authority and admission for a live database Run. */
  async function startCall() {
    const ctx = await setup();
    const { fixture, f, product, realtime } = ctx;
    const { store, database } = fixture;
    const sessionId = randomUUID();
    const opened = await store.startVoiceCall({
      sessionId,
      ownerId: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
    });
    if (opened.busy) throw new Error("Expected the first call to start");
    const { runId, threadId } = opened;
    const { bindingGeneration } = await startPersonalQueuedRunFixture(store, runId, f.runnerBootId);
    const thread = await store.getThreadForOwner(threadId, f.userId);
    if (!thread) throw new Error("Expected the Voice conversation");
    const voice: RunCaller = {
      ...ctx.caller,
      key: `run:${runId}`,
      thread,
      accessMode: thread.accessMode,
      claims: { ...ctx.caller.claims, runId, threadId, bindingGeneration },
    };
    const commands = new CommandTools({
      database,
      realtime,
      registry: {} as never,
      requests: () => undefined,
      administration: {} as never,
      secretDigestKey: Buffer.alloc(32),
    });
    const mcp = new OpensteerMcpService({
      store,
      callers: { authenticate: async () => voice },
      handlers: agentToolHandlers({
        product,
        commands,
        administration: {} as never,
        triggers: {} as never,
        devices: {} as never,
        tabs: {} as never,
      }),
    });
    onTestFinished(() => mcp.close());
    const read = (caller = voice) =>
      mcp.callTool(
        "test",
        "opensteer_state",
        { area: "view" },
        { operationKey: randomUUID(), caller },
      );
    const show = (target: unknown, operationKey: string = randomUUID(), caller = voice) =>
      mcp.callTool("test", "show_to_person", { target }, { operationKey, caller });
    return { ...ctx, mcp, voice, read, show, runId, threadId, bindingGeneration, sessionId };
  }

  it("round-trips a voice observation and navigation on the personal app socket", async () => {
    const { fixture, f, mcp, realtime, sessionId, runId, threadId, read, show } = await startCall();
    const origin = "https://opensteer.example";
    const session = {
      id: createId("authSession"),
      createdAt: new Date().toISOString(),
      expiresAt: "2099-01-01T00:00:00.000Z",
      absoluteExpiresAt: "2099-01-01T00:00:00.000Z",
      user: {
        id: f.userId,
        displayName: "Owner",
        email: "owner@example.com",
        emailVerified: true,
        image: null,
        disabledAt: null,
      },
    };
    const app = await createHostServer(
      hostServerTestDependencies({
        store: fixture.store,
        agentTools: mcp,
        realtime,
        authenticator: new HostAuthenticator({
          publicUrl: new URL(origin),
          identity: {
            configuration: async () => ({ localPasswordEnabled: true, oidcProviders: [] }),
            nativeOpenIdConfiguration: () => undefined,
            requireSession: async () => session,
          } as never,
        }),
        discovery: signHostDiscovery(generateKeyPairSync("ed25519"), {
          canonicalOrigin: origin,
          deploymentId: f.deploymentId,
          hostInstanceId: createId("hostInstance"),
          hostKey: { algorithm: "Ed25519" },
          deploymentShape: { kind: "personal" },
        }),
      }),
    );
    onTestFinished(() => app.close());
    const baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(new URL("/.well-known/opensteer", baseUrl));
    const descriptor = HostDescriptorSchema.parse(await response.json());
    expect(descriptor.capabilities).toContain("workspace-v1");
    const headers = { cookie: "session=test", origin };
    const client = new HttpHostClient({
      baseUrl,
      capabilities: knownHostCapabilities(descriptor.capabilities),
      fetch: (url, init) => {
        const requestHeaders = new Headers(init?.headers);
        requestHeaders.set("cookie", headers.cookie);
        requestHeaders.set("origin", origin);
        return fetch(url, { ...init, headers: requestHeaders });
      },
      webSocketFactory: (url) => new WebSocket(url, { headers }) as unknown as WebSocketClient,
    });
    onTestFinished(() => client.dispose());
    await client.load();
    expect(client.workspaceAvailable).toBe(true);
    const bindings = vi.spyOn(realtime, "bindWorkspace");
    const lastBinding = () => bindings.mock.calls.at(-1)?.[1];
    const unavailable = { area: "view", view: { status: "unavailable" } };
    expect(await read()).toEqual(unavailable);
    const before = {
      screen: "settings",
      revision: "r1",
      taskId: null,
      tabId: null,
      actions: ["back"],
    };
    const after = { screen: "task", revision: "r2", taskId: f.threadId, tabId: null, actions: [] };
    const device = vi.fn(async ({ target }: WorkspaceRequest) =>
      target
        ? { status: "changed" as const, view: after }
        : { status: "observed" as const, view: before },
    );
    // Even on the same signed-in device, another call cannot lend this Run its view.
    const otherCall = randomUUID();
    client.bindWorkspace(otherCall, device);
    await expect.poll(lastBinding).toBe(otherCall);
    expect(await read()).toEqual(unavailable);
    const release = client.bindWorkspace(sessionId, device);
    await expect.poll(lastBinding).toBe(sessionId);
    expect(await read()).toEqual({ area: "view", view: { status: "observed", ...before } });
    const target = { action: "back", revision: before.revision };
    expect(await show(target)).toEqual({ status: "changed", view: after, connectedDevices: 1 });
    expect(
      device.mock.calls.map(([{ threadId, runId, target }]) => ({ threadId, runId, target })),
    ).toEqual([
      { threadId, runId, target: undefined },
      { threadId, runId, target },
    ]);
    release();
    await expect.poll(lastBinding).toBeNull();
    expect(await read()).toEqual(unavailable);
  });

  it("observes and changes the calling device through the live Run, once per operation", async () => {
    const { f, realtime, read, show, runId, threadId, sessionId, messages } = await startCall();
    const workspace = vi.spyOn(realtime, "workspace");
    const old = { screen: "task", revision: "r1", taskId: f.threadId, tabId: null };
    const view = {
      screen: "settings",
      revision: "r2",
      taskId: null,
      tabId: null,
      actions: ["back"],
      atSpeech: old,
      draft: true,
    };
    const target = { action: "back", revision: view.revision };
    const changed = { status: "changed" as const, view: { ...old, revision: "r3", actions: [] } };
    workspace.mockResolvedValueOnce({ status: "observed", view }).mockResolvedValueOnce(changed);
    expect(await read()).toEqual({ area: "view", view: { status: "observed", ...view } });
    expect(await show(target, "back")).toEqual({ ...changed, connectedDevices: 1 });
    expect(await show(target, "back")).toEqual({
      status: "already-requested",
    });
    expect(workspace.mock.calls).toEqual([
      [f.userId, sessionId, { runId, threadId, target: undefined }, undefined],
      [f.userId, sessionId, { runId, threadId, target }, undefined],
    ]);
    expect(messages).toHaveLength(0);
  });

  it("reports stale, missing and uncertain views without replaying a navigation or broadcasting it", async () => {
    const { f, realtime, show, tabId, messages } = await startCall();
    const workspace = vi.spyOn(realtime, "workspace");
    const view = { revision: "r2", taskId: f.threadId, tabId: null, actions: ["back"] };
    workspace
      .mockResolvedValueOnce({ status: "stale", view })
      .mockResolvedValueOnce({ status: "unavailable" })
      .mockResolvedValueOnce({ status: "sent-unconfirmed" });
    expect(await show({ action: "back", revision: "r1" })).toEqual({
      status: "stale",
      view,
      connectedDevices: 1,
    });
    expect(await show({ referenceId: createId("request") })).toEqual({
      status: "unavailable",
      connectedDevices: 1,
    });
    expect(await show({ tabId }, "open")).toEqual({
      status: "sent-unconfirmed",
      connectedDevices: 1,
    });
    expect(await show({ tabId }, "open")).toEqual({
      status: "already-requested",
    });
    expect(workspace).toHaveBeenCalledTimes(3);
    expect(messages).toHaveLength(0);
  });

  it("keeps a disconnected call's reads and navigation off the person's other devices", async () => {
    const { f, read, show, tabId, realtime, messages } = await startCall();
    const workspace = vi.spyOn(realtime, "workspace");
    expect(await read()).toEqual({ area: "view", view: { status: "unavailable" } });
    for (const target of [{ tabId }, { taskId: f.threadId }, { action: "back", revision: "r1" }]) {
      expect(await show(target)).toEqual({ status: "unavailable", connectedDevices: 0 });
    }
    expect(workspace).toHaveBeenCalledTimes(4);
    expect(messages).toHaveLength(0);
  });

  it("refuses inaccessible targets and caller-supplied addresses before reaching a device", async () => {
    const { realtime, messages, show, read, caller, voice, sessionId } = await startCall();
    const workspace = vi.spyOn(realtime, "workspace");
    const target = { action: "back", revision: "r1" };
    expect(await read(caller)).toEqual({ area: "view", view: { status: "unavailable" } });
    await expect(show(target, "task-nav", caller)).rejects.toMatchObject({ code: "bad_request" });
    await expect(show({ ...target, sessionId })).rejects.toMatchObject({ name: "ZodError" });
    await expect(show({ tabId: "missing" })).rejects.toMatchObject({ code: "not_found" });
    const taskId = createId("thread");
    await expect(show({ taskId })).rejects.toMatchObject({
      code: "not_found",
      message: "Task is unavailable",
    });
    await expect(show({ referenceId: taskId })).rejects.toMatchObject({ name: "ZodError" });
    const userId = createId("user");
    const other = { ...voice, userId, claims: { ...voice.claims, requestedBy: userId } };
    await expect.soft(read(other)).rejects.toMatchObject({ code: "not_found" });
    await expect.soft(show(target, "other", other)).rejects.toMatchObject({ code: "forbidden" });
    expect(workspace).not.toHaveBeenCalled();
    expect(messages).toHaveLength(0);
  });

  it("ends observation and navigation when the call stops, including retries", async () => {
    const {
      fixture,
      f,
      realtime,
      messages,
      read,
      show,
      sessionId,
      threadId,
      runId,
      bindingGeneration,
    } = await startCall();
    const target = { action: "back", revision: "r1" };
    const workspace = vi.spyOn(realtime, "workspace").mockResolvedValue({ status: "unavailable" });
    await show(target, "go");
    await fixture.store.stopVoiceCall(f.userId, sessionId);
    await expect(read()).rejects.toMatchObject({ code: "not_found" });
    await expect(show(target)).rejects.toMatchObject({ code: "forbidden" });
    await fixture.store.commitRunnerEvent({
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration,
        runId,
        threadId,
        environmentId: f.environmentId,
        type: "run.interrupted",
        ordinal: 1,
        data: { status: "interrupted" },
      }),
    });
    await expect(read()).rejects.toMatchObject({ code: "not_found" });
    await expect(show(target, "go")).rejects.toMatchObject({ code: "forbidden" });
    await expect(show(target)).rejects.toMatchObject({ code: "forbidden" });
    expect(workspace).toHaveBeenCalledTimes(1);
    expect(messages).toHaveLength(0);
  });
});
