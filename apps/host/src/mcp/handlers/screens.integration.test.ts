import { createId, DeviceIdSchema, OpensteerError, TabIdSchema, type Tab } from "@opensteer/core";
import { HttpHostClient, type WebSocketClient } from "@opensteer/client/host";
import { HostDescriptorSchema, knownHostCapabilities } from "@opensteer/deployment-authority";
import { TabStore, type DatabaseSchema } from "@opensteer/database";
import { createStoreFixture, pendingEvent } from "@opensteer/database/test-support/store";
import { startPersonalQueuedRunFixture } from "@opensteer/database/test-support/personal-run";
import { RealtimeHub } from "@opensteer/orchestration";
import type { WorkspaceRequest, WorkspaceResult } from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { HostAuthenticator } from "../../identity/auth.js";
import { signHostDiscovery } from "../../identity/host-keys.js";
import { createHostServer } from "../../server.js";
import { hostServerTestDependencies } from "../../server/host-server-test-harness.js";
import { CommandTools } from "./commands.js";
import { agentToolHandlers } from "./index.js";
import { OpensteerMcpService } from "../opensteer-mcp-service.js";
import { ScreenTools } from "./screens.js";
import type { AgentCaller, RunCaller } from "../agent-caller.js";
import { show_to_person } from "@opensteer/agent-tools/tools";

const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);
integration("the person's screens", () => {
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
    const screens = new ScreenTools({
      database: fixture.database as unknown as Kysely<DatabaseSchema>,
      store: fixture.store,
      realtime,
      tabs: {
        authorizeShow: async (actor, id) => {
          if (actor.kind !== "run" || !(await tabs.get(actor.claims.requestedBy, id)))
            throw new OpensteerError({ code: "not_found", message: "Tab not found." });
          return { tabId: id, title: "Phone" } as Tab;
        },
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
    /** The person's open apps, as the hub lists them, and what each was asked. */
    const open = (...ids: string[]) => {
      const views = new Map(
        ids.map((id) => [id, { revision: "r1", taskId: null, tabId: null, actions: [] }]),
      );
      vi.spyOn(realtime, "screens").mockImplementation((userId, callId) =>
        userId === f.userId && callId === undefined
          ? ids.map((screenId) => ({
              screenId,
              app: "desktop",
              device: "computer",
              foreground: screenId === ids[0],
              call: false,
            }))
          : [],
      );
      return vi
        .spyOn(realtime, "askScreen")
        .mockImplementation(async (_userId, screenId, { target }): Promise<WorkspaceResult> => {
          const view = views.get(screenId)!;
          return target
            ? { status: "changed", view: { ...view, ...target, revision: "r2" } }
            : { status: "observed", view };
        });
    };
    const show = (input: object, operationKey: string = randomUUID(), by = caller) =>
      screens.show({ caller: by, input: show_to_person.input.parse(input), operationKey });
    return { fixture, f, tabs, tabId, caller, screens, realtime, open, show };
  }

  it("shows a tab or a task whatever the person has open, once, and says what is there now", async () => {
    const { f, tabs, tabId, show, open } = await setup();
    // Nothing says which task is on that screen: it is not this one's, and that is no matter.
    const asked = open("mac");
    const view = { revision: "r2", taskId: null, tabId, actions: [] };
    expect(await show({ target: { tabId } }, "phone")).toEqual({
      status: "changed",
      screenId: "mac",
      foreground: true,
      view,
    });
    expect(await show({ target: { tabId } }, "phone")).toEqual({ status: "already-requested" });
    expect(asked.mock.calls).toEqual([
      [f.userId, "mac", { threadId: f.threadId, runId: f.runId, target: { tabId } }, undefined],
    ]);
    expect(await show({ target: { taskId: f.threadId } })).toMatchObject({
      status: "changed",
      view: { taskId: f.threadId },
    });
    await tabs.close(f.userId, [tabId], "close");
    await expect(show({ target: { tabId } })).rejects.toMatchObject({ code: "not_found" });
    await expect(show({ target: { taskId: createId("thread") } })).rejects.toMatchObject({
      code: "not_found",
    });
    expect(asked).toHaveBeenCalledTimes(2);
    for (const target of [{ current: true }, { runId: f.runId }])
      expect(show_to_person.input.safeParse({ target }).success).toBe(false);
  });

  it("goes to the screen the person is on, or the one the agent names", async () => {
    const { f, caller, screens, show, open } = await setup();
    const asked = open("mac", "phone");
    expect(await screens.look(caller)).toEqual(
      ["mac", "phone"].map((screenId) => ({
        screenId,
        app: "desktop",
        device: "computer",
        foreground: screenId === "mac",
        call: false,
        revision: "r1",
        taskId: null,
        tabId: null,
        actions: [],
      })),
    );
    const target = { taskId: f.threadId };
    expect(await show({ target })).toMatchObject({ screenId: "mac" });
    // Chosen though the person cannot see it now: the agent is told.
    expect(await show({ target, screenId: "phone" })).toMatchObject({
      status: "changed",
      screenId: "phone",
      foreground: false,
    });
    asked.mockClear();
    await expect(show({ target, screenId: "gone" })).rejects.toMatchObject({ code: "not_found" });
    expect(asked).not.toHaveBeenCalled();
  });

  it("gives the agent a link whenever the target may not be on screen", async () => {
    const { f, tabId, realtime, show, open } = await setup();
    const link = `[Phone](opensteer:tab/${tabId})`;
    const next = "They may not have it in view. Put the link in your reply.";
    expect(await show({ target: { tabId } })).toEqual({ status: "no-screen-open", link, next });
    expect(await show({ target: { taskId: f.threadId } })).toEqual({
      status: "no-screen-open",
      link: expect.stringContaining(`opensteer:${f.threadId}`),
      next,
    });
    open("mac");
    const dialog = { revision: "r1", taskId: null, tabId: null, overlay: "dialog", actions: [] };
    for (const result of [
      { status: "unavailable", view: dialog },
      { status: "sent-unconfirmed" },
      { status: "busy" },
    ] satisfies WorkspaceResult[]) {
      vi.spyOn(realtime, "askScreen").mockResolvedValueOnce(result);
      expect(await show({ target: { tabId } })).toEqual({
        ...result,
        screenId: "mac",
        foreground: true,
        link,
        next,
      });
    }
    vi.spyOn(realtime, "askScreen").mockResolvedValueOnce({ status: "unavailable" });
    expect(await show({ target: { taskId: f.threadId } })).toMatchObject({
      link: expect.stringContaining(`opensteer:${f.threadId}`),
    });
  });

  it("tells apps from before screens unless a screen is in view, with whose work it is", async () => {
    const { f, tabId, realtime, fixture, show, open } = await setup();
    const told = vi.spyOn(realtime, "tellOldApps").mockResolvedValue(1);
    const message = { type: "host.show", threadId: f.threadId, runId: f.runId, target: { tabId } };
    expect(await show({ target: { tabId } })).toMatchObject({
      status: "sent-unconfirmed",
      link: `[Phone](opensteer:tab/${tabId})`,
    });
    expect(told).toHaveBeenLastCalledWith(f.userId, message);
    // A task on such an app shows what is done for it, however far down.
    const above = { threadIds: [createId("thread")], runIds: [createId("run")], depth: 1 };
    vi.spyOn(fixture.store, "delegationAbove").mockResolvedValueOnce(above);
    await show({ target: { tabId } });
    expect(told).toHaveBeenLastCalledWith(f.userId, {
      ...message,
      aboveThreadIds: above.threadIds,
      aboveRunIds: above.runIds,
    });
    told.mockClear();
    expect(await show({ target: { referenceId: f.runId } })).toEqual({ status: "no-screen-open" });
    open("mac", "phone");
    await show({ target: { tabId } });
    await show({ target: { tabId }, screenId: "phone" });
    expect(told).not.toHaveBeenCalled();
    // The only screen is behind something else, and the person may be on an older phone.
    vi.mocked(realtime.screens).mockReturnValue([
      { screenId: "mac", foreground: false, call: false },
    ]);
    expect(await show({ target: { tabId } })).toMatchObject({
      status: "changed",
      foreground: false,
      link: expect.stringContaining(tabId),
    });
    expect(told).toHaveBeenCalledExactlyOnceWith(f.userId, message);
  });

  /** Exercise MCP schema projection, caller authority and admission for a live database Run. */
  async function startCall() {
    const ctx = await setup();
    const { fixture, f, screens } = ctx;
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
      screens,
      registry: {} as never,
      requests: () => undefined,
      administration: {} as never,
      secretDigestKey: Buffer.alloc(32),
    });
    const mcp = new OpensteerMcpService({
      store,
      callers: { authenticate: async () => voice },
      handlers: agentToolHandlers({
        product: undefined as never,
        screens,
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
    const show = (
      target: unknown,
      operationKey: string = randomUUID(),
      caller: AgentCaller = voice,
    ) => mcp.callTool("test", "show_to_person", { target }, { operationKey, caller });
    return { ...ctx, mcp, voice, read, show, runId, threadId, bindingGeneration, sessionId };
  }

  it("reads and changes an open app over its socket, in a call and out of one", async () => {
    const { fixture, f, mcp, caller, realtime, sessionId, read, show } = await startCall();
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
    expect(descriptor.capabilities).toEqual(expect.arrayContaining(["workspace-v1", "screens-v1"]));
    const headers = { cookie: "session=test", origin };
    const client = new HttpHostClient({
      baseUrl,
      origin: { app: "desktop", device: "computer" },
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
    const answers = vi.spyOn(realtime, "setAnswers");
    const told = () => answers.mock.calls.at(-1)?.slice(1);
    expect(await read()).toEqual({ area: "view", view: { screens: [] } });
    const before = {
      screen: "settings",
      revision: "r1",
      taskId: null,
      tabId: null,
      actions: ["back"],
    };
    const after = { screen: "task", revision: "r2", taskId: f.threadId, tabId: null, actions: [] };
    const device = vi.fn(
      async ({ target }: Pick<WorkspaceRequest, "target">): Promise<WorkspaceResult> =>
        target ? { status: "changed", view: after } : { status: "observed", view: before },
    );
    // Open and in no call: any task's agent sees this window and shows things on it.
    const close = client.bindScreen(device);
    const shown = { app: "desktop", device: "computer", foreground: true };
    const window = { ...shown, focused: true };
    await expect.poll(told).toEqual([null, window]);
    const task = await read(caller);
    const screenId = expect.any(String);
    expect(task).toEqual({
      area: "view",
      view: { screens: [{ screenId, ...shown, call: false, ...before }] },
    });
    expect(await show({ taskId: f.threadId }, randomUUID(), caller)).toEqual({
      status: "changed",
      screenId,
      foreground: true,
      view: after,
    });
    // The call's agent has only the app its own call is on.
    expect(await read()).toEqual({ area: "view", view: { screens: [] } });
    client.holdCall(randomUUID())();
    const hangUp = client.holdCall(sessionId);
    await expect.poll(told).toEqual([sessionId, window]);
    expect(await read()).toEqual({
      area: "view",
      view: { screens: [{ screenId, ...shown, call: true, ...before }] },
    });
    const target = { action: "back", revision: before.revision };
    expect(await show(target)).toEqual({
      status: "changed",
      screenId,
      foreground: true,
      view: after,
    });
    expect(device.mock.lastCall?.[0]).toMatchObject({ callId: sessionId, target });
    hangUp();
    await expect.poll(told).toEqual([null, window]);
    expect(await read()).toEqual({ area: "view", view: { screens: [] } });
    close();
    await expect.poll(told).toEqual([null, null]);
    expect(await read(caller)).toEqual({ area: "view", view: { screens: [] } });
  });

  it("keeps a call's agent on the app holding the call, in it and once it is gone", async () => {
    const { f, realtime, read, show, tabId, sessionId } = await startCall();
    const listed = vi.spyOn(realtime, "screens");
    const asked = vi.spyOn(realtime, "askScreen");
    // The person's other apps are open; the one holding the call is not.
    listed.mockImplementation((_userId, callId) =>
      callId === undefined ? [{ screenId: "mac", foreground: true, call: false }] : [],
    );
    expect(await read()).toEqual({ area: "view", view: { screens: [] } });
    for (const target of [{ tabId }, { taskId: f.threadId }, { action: "back", revision: "r1" }])
      expect(await show(target)).toMatchObject({ status: "no-screen-open" });
    expect(asked).not.toHaveBeenCalled();
    listed.mockImplementation((_userId, callId) =>
      callId === sessionId ? [{ screenId: "phone", foreground: true, call: true }] : [],
    );
    const view = { revision: "r2", taskId: f.threadId, tabId: null, actions: ["back"] };
    asked.mockResolvedValueOnce({ status: "stale", view });
    expect(await show({ action: "back", revision: "r1" }, "back")).toEqual({
      status: "stale",
      screenId: "phone",
      foreground: true,
      view,
    });
    expect(await show({ action: "back", revision: "r1" }, "back")).toEqual({
      status: "already-requested",
    });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("refuses inaccessible targets and callers before reaching a screen", async () => {
    const { realtime, open, show, read, voice } = await startCall();
    const asked = open("mac");
    const target = { action: "back", revision: "r1" };
    await expect(show({ ...target, sessionId: randomUUID() })).rejects.toMatchObject({
      name: "ZodError",
    });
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
    await expect.soft(show(target, "other", other)).rejects.toMatchObject({
      code: expect.stringMatching(/^(not_found|forbidden)$/u),
    });
    expect(realtime.screens).not.toHaveBeenCalled();
    expect(asked).not.toHaveBeenCalled();
  });

  it("ends observation and navigation when the call stops, including retries", async () => {
    const { fixture, f, realtime, read, show, sessionId, threadId, runId, bindingGeneration } =
      await startCall();
    const target = { action: "back", revision: "r1" };
    vi.spyOn(realtime, "screens").mockReturnValue([
      { screenId: "phone", foreground: true, call: true },
    ]);
    const asked = vi.spyOn(realtime, "askScreen").mockResolvedValue({ status: "unavailable" });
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
    expect(asked).toHaveBeenCalledTimes(1);
  });
});
