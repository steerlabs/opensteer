import { createId, ThreadIdSchema, type AgentGrant } from "@opensteer/core";
import {
  admitExecution,
  AgentConnectionStore,
  authorizeTarget,
  ChannelStore,
  lineagePersonalContext,
} from "@opensteer/database";
import {
  createStoreFixture,
  pendingEvent,
  testContinuationIdentity,
  testMessagingRunnerId,
} from "@opensteer/database/test-support/store";
import { describe, expect, it, vi } from "vitest";
import { agentToolFailure } from "../mcp/agent-tool-failure.js";
import { lastService, serveMcp } from "../mcp/connection-caller.test-support.js";
import { ChannelService } from "./channel-service.js";

type Store = Awaited<ReturnType<typeof createStoreFixture>>;

/** The Host's ingress as it runs: messages committed the way the messaging runtime sends them. */
async function host(
  storeFixture: Store,
  options: Parameters<Store["createBridgeFixture"]>[1],
  suffix: string,
) {
  const bridge = await storeFixture.createBridgeFixture(suffix, options);
  await serveMcp(storeFixture);
  // Something that happens after a message is decided and before your own agents get it.
  let race: (() => Promise<unknown>) | undefined;
  const service = new ChannelService({
    channels: new ChannelStore(storeFixture.database),
    credentials: {} as never,
    relay: { connectedRunnerIds: () => [], deliveriesAvailable: () => undefined } as never,
    store: storeFixture.store,
    bridgeTools: () => ({
      callTool: async (...call: Parameters<NonNullable<typeof lastService>["callTool"]>) => {
        const next = race;
        race = undefined;
        await next?.();
        return lastService!.callTool(...call);
      },
    }),
    onError: (error) => {
      throw error;
    },
  });
  service.start();
  /** A message the messaging runtime hands the Home; it may wait before it is decided. */
  const commit = async (input: Parameters<typeof bridge.event>[0]) => {
    const committed = await service.handleRuntimeRequest(testMessagingRunnerId, {
      operation: "ingress.commit",
      payload: { connectionId: bridge.configured.connection.id, event: bridge.event(input) },
    } as never);
    return (committed as { ingressId: string }).ingressId;
  };
  const send = async (input: Parameters<typeof bridge.event>[0]) => settled(await commit(input));
  const settled = async (ingressId: string) => {
    await vi.waitFor(
      async () => {
        const row = await storeFixture.database
          .selectFrom("channelIngressEvents")
          .select(["status", "lastError"])
          .where("id", "=", ingressId as never)
          .executeTakeFirstOrThrow();
        expect(["adopted", "ignored"]).toContain(row.status);
      },
      { timeout: 20_000, interval: 50 },
    );
    return storeFixture.database
      .selectFrom("channelIngressEvents")
      .select(["status", "lastError"])
      .where("id", "=", ingressId as never)
      .executeTakeFirstOrThrow();
  };
  const tasks = () =>
    storeFixture.database
      .selectFrom("threads")
      .select(["id", "originConnectionId", "accessMode"])
      .where("originConnectionId", "=", bridge.bridge.id)
      .execute();
  const runsOf = (threadId: string) =>
    storeFixture.database
      .selectFrom("runs")
      .select(["id", "connectionId", "status"])
      .where("threadId", "=", ThreadIdSchema.parse(threadId))
      .orderBy("createdAt")
      .execute();
  const raceNext = (hook: () => Promise<unknown>) => {
    race = hook;
  };
  /** The one-line notices the chat was sent, in order. */
  const lines = async () =>
    (
      await storeFixture.database
        .selectFrom("bridgeDeliveries")
        .select("content")
        .where("bridgeId", "=", bridge.bridge.id)
        .where("kind", "=", "status")
        .orderBy("createdAt")
        .execute()
    ).map(({ content }) => (content as { text: string }[])[0]!.text);
  /** A Run started on the person's computer, as a Runner would start it; `emit` reports on it. */
  const beginRun = async (runId: string, threadId: string, key: string) => {
    const { store, database } = storeFixture;
    const execute = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", runId as never)
      .where("type", "=", "run.execute")
      .executeTakeFirstOrThrow();
    await store.claimCommand(execute.id, `${key}-dispatcher`);
    const { harnessInstanceId } = await database
      .selectFrom("runs")
      .select("harnessInstanceId")
      .where("id", "=", runId as never)
      .executeTakeFirstOrThrow();
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId,
      leaseTokenHash: `${key}-lease`,
      runnerBootId: `${key}-boot`,
      runnerId: bridge.fixture.runnerId,
      runId: runId as never,
      threadId: threadId as never,
    });
    let ordinal = 0;
    const emit = (type: string, data: unknown) =>
      store.commitRunnerEvent({
        environmentId: bridge.fixture.environmentId,
        runnerId: bridge.fixture.runnerId,
        runnerBootId: `${key}-boot`,
        event: pendingEvent({
          bindingGeneration: binding.bindingGeneration,
          environmentId: bridge.fixture.environmentId,
          runId: runId as never,
          threadId: threadId as never,
          ordinal: ordinal++,
          type,
          data,
        } as never),
      });
    await emit("run.started", { status: "running" });
    // As an engine does once it holds a native session, so the task's next Run continues it.
    const { providerSessionId } = await database
      .selectFrom("runs")
      .select("providerSessionId")
      .where("id", "=", runId as never)
      .executeTakeFirstOrThrow();
    await store.bindProviderSession({
      bindingGeneration: binding.bindingGeneration,
      harnessInstanceId,
      providerSessionId: providerSessionId!,
      providerSessionReference: `native-session-${threadId}`,
      runId: runId as never,
      runnerBootId: `${key}-boot`,
      runnerId: bridge.fixture.runnerId,
      threadId: threadId as never,
    });
    return emit;
  };
  return { ...bridge, service, send, commit, settled, tasks, runsOf, raceNext, lines, beginRun };
}

describe("a message from a chat reaches your own agents only as its bridge", () => {
  it("starts a task in the bridge's lineage for the person, and answers nobody else", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "only-me");
    try {
      // The person's own account, linked by the code they sent.
      expect(await f.send({ eventId: "m1", text: "Summarize my week" })).toMatchObject({
        status: "adopted",
      });
      const [task] = await f.tasks();
      expect(task).toMatchObject({ accessMode: "approval-required" });
      const [run] = await f.runsOf(task!.id);
      expect(run).toMatchObject({ connectionId: f.bridge.id });
      // Someone else in the same direct-message account: ignored, and nothing is said.
      expect(
        await f.send({ eventId: "m2", externalUserId: "U-STRANGER", displayName: "Eve" }),
      ).toMatchObject({ status: "ignored", lastError: "Only the person may message this bridge" });
      expect(await f.tasks()).toHaveLength(1);
      // The person's next message goes to the same task.
      expect(await f.send({ eventId: "m3", text: "And next week" })).toMatchObject({
        status: "adopted",
      });
      expect(await f.tasks()).toHaveLength(1);
      const inputs = await storeFixture.database
        .selectFrom("threadInputs")
        .select(["connectionId", "replyTarget"])
        .where("threadId", "=", task!.id)
        .execute();
      expect(inputs).toHaveLength(2);
      expect(inputs.every((input) => input.connectionId === f.bridge.id)).toBe(true);
      // "stop" interrupts it; the chat may only ever reduce what happens.
      expect(await f.send({ eventId: "m4", text: "stop" })).toMatchObject({ status: "adopted" });
      expect(
        await storeFixture.database
          .selectFrom("commands")
          .select("type")
          .where("threadId", "=", task!.id)
          .where("type", "=", "run.interrupt")
          .execute(),
      ).not.toEqual([]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("runs work from anyone in its one channel without the person's personal context", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(
      storeFixture,
      { senders: "anyone", conversation: { id: "C-team", name: "#team" } },
      "anyone",
    );
    try {
      expect(
        await f.send({ eventId: "a1", externalUserId: "U-COLLEAGUE", displayName: "Alex" }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [run] = await f.runsOf(task!.id);
      expect(await lineagePersonalContext(storeFixture.database, run!.connectionId)).toBe(false);
      // The task never had a personal session, not even for a moment before its first Run.
      expect(
        await storeFixture.database
          .selectFrom("providerSessions")
          .select(["personalContext", "active"])
          .where("threadId", "=", task!.id)
          .execute(),
      ).toEqual([{ personalContext: false, active: true }]);
      // A message nobody addressed to the bot in a thread it never joined starts nothing.
      expect(
        await f.send({ eventId: "a2", trigger: "conversation-followup", threadId: "999.000" }),
      ).toMatchObject({ status: "ignored" });
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("gives a selected bridge's Runs only what its grant holds", async () => {
    const storeFixture = await createStoreFixture();
    const grant: AgentGrant = { scope: "selected", tasks: true, resources: [] };
    const f = await host(storeFixture, { grant }, "selected");
    try {
      expect(await f.send({ eventId: "s1" })).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [run] = await f.runsOf(task!.id);
      const admitted = await admitExecution(storeFixture.database, {
        ownerUserId: f.fixture.userId,
        subject: { kind: "binding", bindingId: `run:${run!.id}` },
      });
      expect(admitted).toMatchObject({ actor: "agent", mode: "approval-required" });
      for (const target of [
        { kind: "browser-profile", profileId: createId("browserProfile") },
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: `plg_${crypto.randomUUID()}` },
        },
        { kind: "browser-profile", profileId: createId("browserProfile") },
      ] as const)
        expect(authorizeTarget(admitted, target as never)).toBeNull();
      // And it never reaches the person's own tasks: it reads as not there, as the tools' one
      // refusal under a grant says it (AD11).
      const outside = await lastService!
        .callTool(
          "",
          "opensteer_task_send",
          { taskId: f.fixture.thread.id, message: "Hi", delivery: "queue" },
          {
            caller: {
              kind: "connection",
              key: `connection:${f.bridge.id}`,
              connectionId: f.bridge.id,
              userId: f.fixture.userId,
              accessMode: "approval-required",
              grant,
              grantRevision: f.bridge.grantRevision!,
              agentConnection: admitted.agentConnection!,
            },
            operationKey: "outside",
          },
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(agentToolFailure(outside, "write", undefined, true)).toMatchObject({
        code: "not_found",
      });
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("asks the person in Opensteer, sends the chat only a link, and takes no answer from it", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "needs-you");
    try {
      expect(await f.send({ eventId: "r1", text: "Read my email" })).toMatchObject({
        status: "adopted",
      });
      const [task] = await f.tasks();
      const [run] = await f.runsOf(task!.id);
      // Its Run starts on the person's computer, as a Runner would start it.
      const { store } = storeFixture;
      const execute = await storeFixture.database
        .selectFrom("commands")
        .select("id")
        .where("runId", "=", run!.id as never)
        .where("type", "=", "run.execute")
        .executeTakeFirstOrThrow();
      await store.claimCommand(execute.id, "needs-you-dispatcher");
      const harness = await storeFixture.database
        .selectFrom("runs")
        .select("harnessInstanceId")
        .where("id", "=", run!.id as never)
        .executeTakeFirstOrThrow();
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: harness.harnessInstanceId,
        leaseTokenHash: "needs-you-lease",
        runnerBootId: "needs-you-boot",
        runnerId: f.fixture.runnerId,
        runId: run!.id as never,
        threadId: task!.id,
      });
      await store.commitRunnerEvent({
        environmentId: f.fixture.environmentId,
        runnerId: f.fixture.runnerId,
        runnerBootId: "needs-you-boot",
        event: pendingEvent({
          bindingGeneration: binding.bindingGeneration,
          environmentId: f.fixture.environmentId,
          runId: run!.id as never,
          threadId: task!.id,
          ordinal: 0,
          type: "run.started",
          data: { status: "running" },
        }),
      });
      // The task's Run needs the person: a Request, as any Run would raise it.
      const { request } = await storeFixture.store.requests.create({
        callId: "needs-profile",
        kind: "browser.access",
        mode: "durable",
        originatingRunId: run!.id as never,
        originatingThreadId: task!.id,
        requestedBy: f.fixture.userId,
        requiredActor: "requester",
        payload: {
          kind: "browser.access",
          reason: "Read email",
          suggestion: { kind: "user_choice" },
        },
        presentation: {
          kind: "external",
          title: "Choose a profile",
          subject: { kind: "task", id: task!.id },
        },
      });
      // It waits in the task.
      expect(
        await storeFixture.database
          .selectFrom("personalAttention")
          .select(["kind", "requestId"])
          .where("requestId", "=", request.id)
          .execute(),
      ).toEqual([{ kind: "request", requestId: request.id }]);
      // The chat hears one line with the task's link, and nothing of what was asked.
      const notices = await storeFixture.database
        .selectFrom("bridgeDeliveries")
        .select(["content", "kind"])
        .where("bridgeId", "=", f.bridge.id)
        .where("kind", "=", "status")
        .execute();
      expect(notices).toHaveLength(1);
      const text = JSON.stringify(notices[0]!.content);
      expect(text).toContain("Waiting for an answer:");
      expect(text).toContain(task!.id);
      expect(text).not.toContain("Choose a profile");
      expect(text).not.toContain("Read email");
      // An answer typed in the chat is a message to the task, never an answer to the Request.
      expect(await f.send({ eventId: "r2", text: "yes, allow it" })).toMatchObject({
        status: "adopted",
      });
      expect(await storeFixture.store.requests.get(request.id)).toMatchObject({
        status: "pending",
      });
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("tells a sender who may speak, and only them, that a message came too late or could not start", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "notices");
    try {
      const lines = async () =>
        (
          await storeFixture.database
            .selectFrom("bridgeDeliveries")
            .select("content")
            .where("bridgeId", "=", f.bridge.id)
            .where("kind", "=", "status")
            .orderBy("createdAt")
            .execute()
        ).map(({ content }) => (content as { text: string }[])[0]!.text);
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1_000).toISOString();
      // Too late to act on: the person hears so; a stranger hears nothing.
      expect(await f.send({ eventId: "late-1", occurredAt: twoHoursAgo })).toMatchObject({
        status: "ignored",
      });
      expect(
        await f.send({
          eventId: "late-2",
          occurredAt: twoHoursAgo,
          externalUserId: "U-STRANGER",
          displayName: "Eve",
        }),
      ).toMatchObject({ status: "ignored" });
      expect(await lines()).toEqual([
        "This message arrived too late to act on. Send it again if you still need it.",
      ]);
      // Nothing can start it (no AI account is on): the person hears one line, with no reason.
      await storeFixture.database.updateTable("harnessInstances").set({ enabled: false }).execute();
      expect(await f.send({ eventId: "fail-1", text: "Start something" })).toMatchObject({
        status: "ignored",
      });
      expect(
        await f.send({ eventId: "fail-2", externalUserId: "U-STRANGER", displayName: "Eve" }),
      ).toMatchObject({ status: "ignored" });
      expect(await lines()).toEqual([
        "This message arrived too late to act on. Send it again if you still need it.",
        "Opensteer couldn't start this. Open Opensteer to see why.",
      ]);
      expect(await f.tasks()).toEqual([]);
      // A message that ran out of attempts: the same, for the person only.
      await f.service.close();
      for (const [eventId, externalUserId] of [
        ["dead-1", undefined],
        ["dead-2", "U-STRANGER"],
      ] as const) {
        const committed = await f.channels.commitIngress(
          f.configured.connection.id,
          f.event({ eventId, ...(externalUserId ? { externalUserId } : {}) }),
        );
        await storeFixture.database
          .updateTable("channelIngressEvents")
          .set({ attempts: 20, status: "pending", nextAttemptAt: new Date(0) })
          .where("id", "=", committed.ingressId)
          .execute();
        expect(await f.channels.claimIngress("dead-worker")).toBeNull();
      }
      expect(await lines()).toEqual([
        "This message arrived too late to act on. Send it again if you still need it.",
        "Opensteer couldn't start this. Open Opensteer to see why.",
        "Opensteer couldn't start this. Open Opensteer to see why.",
      ]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("goes on past a kept message it cannot read", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "unread");
    try {
      // Committed without waking the queue, so it is still there to be changed.
      const kept = await f.channels.commitIngress(
        f.configured.connection.id,
        f.event({ eventId: "kept-1" }),
      );
      await storeFixture.database
        .updateTable("channelIngressEvents")
        .set({ event: JSON.stringify({ from: "another version" }) as never })
        .where("id", "=", kept.ingressId)
        .execute();
      expect(await f.send({ eventId: "next-1", text: "And this" })).toMatchObject({
        status: "adopted",
      });
      expect(
        await storeFixture.database
          .selectFrom("channelIngressEvents")
          .select(["status", "lastError"])
          .where("id", "=", kept.ingressId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "ignored", lastError: "The message could not be read" });
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("never lets a stranger's queued message run with the person's context: who may speak is fixed", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(
      storeFixture,
      { senders: "anyone", conversation: { id: "C-fixed", name: "#fixed" } },
      "senders-fixed",
    );
    try {
      // A stranger's message starts a task; their next one waits in its queue.
      const stranger = { externalUserId: "U-STRANGER", displayName: "Eve" };
      expect(await f.send({ eventId: "s1", ...stranger, text: "Start" })).toMatchObject({
        status: "adopted",
      });
      expect(
        await f.send({
          eventId: "s2",
          ...stranger,
          text: "Then this",
          trigger: "conversation-followup",
        }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const inputs = () =>
        storeFixture.database
          .selectFrom("threadInputs")
          .select(["messageId", "state"])
          .where("threadId", "=", task!.id)
          .orderBy("createdAt")
          .execute();
      expect((await inputs()).map(({ state }) => state)).toContain("pending");
      // Who may speak cannot be changed on the bridge, by the store or in the database.
      const connections = new AgentConnectionStore(storeFixture.database);
      await expect(
        connections.update(f.fixture.userId, {
          connectionId: f.bridge.id,
          expectedRevision: f.bridge.grantRevision!,
          senders: "owner",
        } as never),
      ).rejects.toMatchObject({ code: "bad_request", reason: "bridge-senders-fixed" });
      await expect(
        storeFixture.database
          .updateTable("agentConnections")
          .set({ bridgeSenders: "owner" })
          .where("id", "=", f.bridge.id)
          .execute(),
      ).rejects.toMatchObject({ constraint: "agent_connections_bridge_senders_fixed" });
      // To change it, the bridge is disconnected: its queued work never runs.
      await connections.revoke(f.fixture.userId, f.bridge.id);
      await storeFixture.store.driveConnectionCleanups({
        stopper: { stop: async () => undefined },
      });
      expect((await inputs()).every(({ state }) => state !== "pending")).toBe(true);
      // And its lineage never gains the person's personal context, whatever comes after.
      expect(await lineagePersonalContext(storeFixture.database, f.bridge.id)).toBe(false);
      const onlyMe = await connections.createBridge({
        userId: f.fixture.userId,
        accountId: f.configured.account.id,
        conversation: { id: "C-fixed", name: "#fixed" },
        senders: "owner",
        accessMode: "approval-required",
        grant: { scope: "selected", tasks: true, resources: [] },
      });
      expect(await lineagePersonalContext(storeFixture.database, f.bridge.id)).toBe(false);
      expect(await f.send({ eventId: "s3", ...stranger, text: "Again" })).toMatchObject({
        status: "ignored",
      });
      expect(
        await storeFixture.database
          .selectFrom("threads")
          .select("id")
          .where("originConnectionId", "=", onlyMe.id)
          .execute(),
      ).toEqual([]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });
  it("takes a message while the computer is off: its task is made and its Run waits", async () => {
    const storeFixture = await createStoreFixture();
    // Nothing here is connected to run it: no Runner claims a command.
    const f = await host(storeFixture, {}, "offline");
    try {
      expect(await f.send({ eventId: "o1", text: "When you can" })).toMatchObject({
        status: "adopted",
      });
      // It was not held back for the computer: taken once, its task made, its Run queued.
      expect(
        await storeFixture.database
          .selectFrom("channelIngressEvents")
          .select("attempts")
          .where("providerEventId", "=", "o1")
          .executeTakeFirstOrThrow(),
      ).toEqual({ attempts: 1 });
      const [task] = await f.tasks();
      expect(await f.runsOf(task!.id)).toEqual([expect.objectContaining({ status: "queued" })]);
      // And nothing is said in the chat about waiting.
      expect(await f.lines()).toEqual([]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("tells the chat a Run failed or was stopped, with the task's link and nothing else", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "run-ends");
    try {
      expect(await f.send({ eventId: "e1", text: "Check the deploy" })).toMatchObject({
        status: "adopted",
      });
      const [task] = await f.tasks();
      const [first] = await f.runsOf(task!.id);
      const failing = await f.beginRun(first!.id, task!.id, "failing");
      await failing("run.failed", {
        status: "failed",
        code: "harness_unavailable",
        message: "The AI engine stopped responding",
        retryable: false,
      });
      const [failed] = await f.lines();
      expect(failed).toMatch(
        /^Something went wrong and the agent could not finish\. The AI engine stopped responding\. Open the task in Opensteer: \S+$/u,
      );
      expect(failed).toContain(task!.id);
      // The next message runs again; "stop" from the chat stops it, and the chat hears so.
      expect(await f.send({ eventId: "e2", text: "Try again" })).toMatchObject({
        status: "adopted",
      });
      const second = (await f.runsOf(task!.id))[1]!;
      const stopping = await f.beginRun(second.id, task!.id, "stopping");
      expect(await f.send({ eventId: "e3", text: "stop" })).toMatchObject({ status: "adopted" });
      await stopping("run.interrupted", { status: "interrupted" });
      const stopped = (await f.lines())[1];
      expect(stopped).toMatch(/^The agent was stopped\. Open the task in Opensteer: \S+$/u);
      expect(stopped).toContain(task!.id);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("refuses a message whose bridge changed or ended while it was on its way", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "races");
    const connections = new AgentConnectionStore(storeFixture.database);
    try {
      // The person changes what the bridge may do after the message was decided: it was
      // admitted under the old revision, so it starts nothing, and its sender hears one line.
      f.raceNext(() =>
        connections.update(f.fixture.userId, {
          connectionId: f.bridge.id,
          expectedRevision: f.bridge.grantRevision!,
          accessMode: "auto",
        }),
      );
      expect(await f.send({ eventId: "g1", text: "Start" })).toMatchObject({ status: "ignored" });
      expect(await f.tasks()).toEqual([]);
      expect(await f.lines()).toEqual([
        "Opensteer couldn't start this. Open Opensteer to see why.",
      ]);
      // Sent again, it is decided under what the bridge holds now.
      expect(await f.send({ eventId: "g2", text: "Start" })).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      expect(task).toMatchObject({ accessMode: "auto" });
      const inputs = () =>
        storeFixture.database
          .selectFrom("threadInputs")
          .select("messageId")
          .where("threadId", "=", task!.id)
          .execute();
      const before = (await inputs()).length;
      // The person disconnects it while the next message is on its way: nothing reaches the
      // task, and an ended bridge says nothing.
      f.raceNext(() => connections.revoke(f.fixture.userId, f.bridge.id));
      expect(await f.send({ eventId: "g3", text: "And this" })).toMatchObject({
        status: "ignored",
      });
      expect(await inputs()).toHaveLength(before);
      expect(await f.lines()).toEqual([
        "Opensteer couldn't start this. Open Opensteer to see why.",
      ]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("holds what a paused chat receives and makes, and delivers each once and in order when the person resumes it", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "paused");
    const { database } = storeFixture;
    try {
      // A Run is under way, and two of the person's next messages wait behind it.
      expect(await f.send({ eventId: "p1", text: "Summarize my week" })).toMatchObject({
        status: "adopted",
      });
      const [task] = await f.tasks();
      const [first] = await f.runsOf(task!.id);
      const emit = await f.beginRun(first!.id, task!.id, "paused-first");
      for (const [eventId, text] of [
        ["p2", "Then next week"],
        ["p3", "And the week after"],
      ] as const)
        expect(await f.send({ eventId, text })).toMatchObject({ status: "adopted" });
      // One more arrives just before the pause and has not been looked at yet.
      const waiting = await f.channels.commitIngress(
        f.configured.connection.id,
        f.event({ eventId: "p4", text: "Last one" }),
      );
      // The person pauses the chat, through the service as the app does.
      await f.service.setConnectionStatus(f.configured.connection.id, f.fixture.userId, "paused");
      // The Run answers while paused: its reply is kept, and nothing is sent.
      const replyIds = [createId("message"), createId("message")];
      await emit("assistant.message", {
        content: [{ type: "text", text: "Reply 1" }],
        messageId: replyIds[0],
      });
      await emit("run.completed", { status: "completed" });
      const inputs = async () =>
        (
          await database
            .selectFrom("threadInputs")
            .innerJoin("messages", "messages.id", "threadInputs.messageId")
            .select(["threadInputs.state", "messages.content"])
            .where("threadInputs.threadId", "=", task!.id)
            .orderBy("threadInputs.createdAt")
            .execute()
        ).map(({ state, content }) => [state, (content as { text: string }[])[0]!.text]);
      expect(await f.channels.claimDelivery(testMessagingRunnerId)).toBeNull();
      // What waits, waits: no Run, nothing cancelled, the last message not decided.
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect((await inputs()).slice(1)).toEqual([
        ["pending", "Then next week"],
        ["pending", "And the week after"],
      ]);
      const ingress = () =>
        database
          .selectFrom("channelIngressEvents")
          .select(["status", "attempts"])
          .where("id", "=", waiting.ingressId)
          .executeTakeFirstOrThrow();
      expect(await ingress()).toEqual({ status: "pending", attempts: 0 });
      // The person resumes it through the service, and the account reports healthy: everything
      // that waited goes on, in order, once.
      await f.service.setConnectionStatus(
        f.configured.connection.id,
        f.fixture.userId,
        "connected",
      );
      await f.service.handleRuntimeRequest(testMessagingRunnerId, {
        operation: "connection.health",
        payload: {
          connectionId: f.configured.connection.id,
          detail: null,
          reason: null,
          status: "connected",
        },
      } as never);
      expect(await f.settled(waiting.ingressId)).toMatchObject({ status: "adopted" });
      await vi.waitFor(async () => expect(await f.runsOf(task!.id)).toHaveLength(2), 20_000);
      const second = (await f.runsOf(task!.id))[1]!;
      expect(
        await database
          .selectFrom("runs")
          .innerJoin("messages", "messages.id", "runs.seedInputId")
          .select("messages.content")
          .where("runs.id", "=", second.id as never)
          .executeTakeFirstOrThrow(),
      ).toMatchObject({ content: [expect.objectContaining({ text: "Then next week" })] });
      expect((await inputs()).map(([state]) => state)).not.toContain("cancelled");
      // In the order they were sent, the one that waited last.
      expect((await inputs()).map(([, text]) => text)).toEqual([
        "Summarize my week",
        "Then next week",
        "And the week after",
        "Last one",
      ]);
      // The next Run answers too: the held reply leaves first, then this one, each once.
      const emitSecond = await f.beginRun(second.id, task!.id, "paused-second");
      await emitSecond("assistant.message", {
        content: [{ type: "text", text: "Reply 2" }],
        messageId: replyIds[1],
      });
      await emitSecond("run.completed", { status: "completed" });
      // Everything the chat was to be sent leaves now, one at a time; the two replies among it
      // leave once each, in the order they were written.
      const delivered: (string | null)[] = [];
      for (let claimed; (claimed = await f.channels.claimDelivery(testMessagingRunnerId));) {
        delivered.push(claimed.delivery.messageId);
        await f.channels.startDeliveryAttempt(claimed.delivery.id, claimed.claimToken);
        await f.channels.finishDelivery({
          deliveryId: claimed.delivery.id,
          claimToken: claimed.claimToken,
          outcome: "sent",
        });
      }
      expect(delivered.filter((id) => replyIds.includes(id as never))).toEqual(replyIds);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("gives a message back when its chat is paused after it was decided, and decides it when it is back", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "pause-race");
    const { database } = storeFixture;
    try {
      expect(await f.send({ eventId: "r1", text: "Start" })).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [run] = await f.runsOf(task!.id);
      await f.beginRun(run!.id, task!.id, "pause-race");
      const pause = () =>
        f.service.setConnectionStatus(f.configured.connection.id, f.fixture.userId, "paused");
      const row = (ingressId: string) =>
        database
          .selectFrom("channelIngressEvents")
          .select(["status", "attempts"])
          .where("id", "=", ingressId as never)
          .executeTakeFirstOrThrow();
      // Decided as work for the task; the chat is paused before your own agents get it.
      let paused = false;
      f.raceNext(async () => {
        await pause();
        paused = true;
      });
      const sent = await f.commit({ eventId: "r2", text: "And this" });
      await vi.waitFor(async () => {
        expect(paused).toBe(true);
        expect((await row(sent)).status).not.toBe("leased");
      }, 20_000);
      expect(await row(sent)).toEqual({ status: "pending", attempts: 0 });
      // Not dropped and not answered: it waits.
      expect(await f.lines()).toEqual([]);
      const inputs = () =>
        database
          .selectFrom("threadInputs")
          .select("messageId")
          .where("threadId", "=", task!.id)
          .execute();
      expect(await inputs()).toHaveLength(1);
      // Back: it is decided like any message, and reaches the task once.
      await f.service.setConnectionStatus(
        f.configured.connection.id,
        f.fixture.userId,
        "connected",
      );
      expect(await f.settled(sent)).toMatchObject({ status: "adopted" });
      expect(await inputs()).toHaveLength(2);
      // A first message, paused on its way to making a task: given back, then makes one.
      // One service at a time, as in a Home: each takes any message waiting.
      await f.service.close();
      const other = await host(storeFixture, {}, "pause-race-create");
      try {
        let otherPaused = false;
        other.raceNext(async () => {
          await other.service.setConnectionStatus(
            other.configured.connection.id,
            other.fixture.userId,
            "paused",
          );
          otherPaused = true;
        });
        const first = await other.commit({ eventId: "r3", text: "Start" });
        await vi.waitFor(async () => {
          expect(otherPaused).toBe(true);
          expect((await row(first)).status).not.toBe("leased");
        }, 20_000);
        expect(await row(first)).toEqual({ status: "pending", attempts: 0 });
        expect(await other.tasks()).toEqual([]);
        await other.service.setConnectionStatus(
          other.configured.connection.id,
          other.fixture.userId,
          "connected",
        );
        expect(await other.settled(first)).toMatchObject({ status: "adopted" });
        expect(await other.tasks()).toHaveLength(1);
      } finally {
        await other.service.close();
      }
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("wakes what waited while the account needed attention once the runtime reports it healthy", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "attention");
    const { database } = storeFixture;
    const health = (status: "connected" | "needs-attention") =>
      f.service.handleRuntimeRequest(testMessagingRunnerId, {
        operation: "connection.health",
        payload: {
          connectionId: f.configured.connection.id,
          detail: status === "connected" ? null : "Signed out",
          reason: status === "connected" ? null : "credentials",
          status,
        },
      } as never);
    try {
      expect(await f.send({ eventId: "a1", text: "Start" })).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [run] = await f.runsOf(task!.id);
      const emit = await f.beginRun(run!.id, task!.id, "attention");
      expect(await f.send({ eventId: "a2", text: "Then this" })).toMatchObject({
        status: "adopted",
      });
      // One more arrives just before it needs attention, not yet looked at.
      const waiting = await f.channels.commitIngress(
        f.configured.connection.id,
        f.event({ eventId: "a3", text: "And this" }),
      );
      await health("needs-attention");
      const replyId = createId("message");
      await emit("assistant.message", {
        content: [{ type: "text", text: "Done" }],
        messageId: replyId,
      });
      await emit("run.completed", { status: "completed" });
      // Held while it needs attention: no next Run, the reply not sent, the message not decided.
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect(await f.channels.claimDelivery(testMessagingRunnerId)).toBeNull();
      expect(
        await database
          .selectFrom("channelIngressEvents")
          .select("status")
          .where("id", "=", waiting.ingressId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "pending" });
      // The runtime reports it healthy again: nothing else is called, and all of it goes on.
      await health("connected");
      expect(await f.settled(waiting.ingressId)).toMatchObject({ status: "adopted" });
      await vi.waitFor(async () => expect(await f.runsOf(task!.id)).toHaveLength(2), 20_000);
      expect((await f.channels.claimDelivery(testMessagingRunnerId))?.delivery.messageId).toBe(
        replyId,
      );
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it('cancels, silently, a queued message whose sender stopped being "me" before its turn', async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "relink");
    const { database } = storeFixture;
    try {
      expect(await f.send({ eventId: "l1", text: "Start" })).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [run] = await f.runsOf(task!.id);
      const emit = await f.beginRun(run!.id, task!.id, "relink");
      // The old phone queues one more message.
      expect(await f.send({ eventId: "l2", text: "Then this" })).toMatchObject({
        status: "adopted",
      });
      // The person links "me" to their new account: the old one is no longer them.
      const { startBridgeOwnerLink } = await import("@opensteer/database");
      const { code } = await startBridgeOwnerLink(database, {
        userId: f.fixture.userId,
        accountId: f.configured.account.id,
      });
      expect(
        await f.send({ eventId: "l3", text: code, externalUserId: "U-NEW-PHONE" }),
      ).toMatchObject({ status: "ignored" });
      expect(
        await database
          .selectFrom("channelIdentities")
          .select("externalUserId")
          .where("accountId", "=", f.configured.account.id)
          .where("linkedUserId", "=", f.fixture.userId)
          .execute(),
      ).toEqual([{ externalUserId: "U-NEW-PHONE" }]);
      const linesBefore = await f.lines();
      // Its turn comes: it is cancelled, runs nothing, and nothing is said.
      await emit("run.completed", { status: "completed" });
      const queued = async () =>
        (
          await database
            .selectFrom("threadInputs")
            .select("state")
            .where("threadId", "=", task!.id)
            .orderBy("createdAt")
            .execute()
        ).map(({ state }) => state)[1];
      // Its turn has come once it is no longer waiting, or a Run was made for it.
      await vi.waitFor(async () => {
        expect((await queued()) !== "pending" || (await f.runsOf(task!.id)).length > 1).toBe(true);
      }, 20_000);
      expect(await queued()).toBe("cancelled");
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect(await f.lines()).toEqual(linesBefore);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it('lets a sender who stopped being "me" on the way create nothing, stop nothing and hear nothing', async () => {
    const storeFixture = await createStoreFixture();
    const { database } = storeFixture;
    const unlinked = (f: Awaited<ReturnType<typeof host>>) => async () =>
      database
        .updateTable("channelIdentities")
        .set({ status: "unlinked", linkedUserId: null })
        .where("accountId", "=", f.configured.account.id)
        .where("externalUserId", "=", f.owner)
        .execute();
    const stopping = await host(storeFixture, {}, "unlink-stop");
    try {
      // Unlink after Stop discovers its scope, before the transaction that would stop it.
      expect(await stopping.send({ eventId: "u1", text: "Start" })).toMatchObject({
        status: "adopted",
      });
      const [task] = await stopping.tasks();
      const [run] = await stopping.runsOf(task!.id);
      await stopping.beginRun(run!.id, task!.id, "unlink-stop");
      const scope = storeFixture.store.taskStopScope.bind(storeFixture.store);
      const stoppingScope = vi.spyOn(storeFixture.store, "taskStopScope");
      stoppingScope.mockImplementationOnce(async (input) => {
        const admitted = await scope(input);
        await unlinked(stopping)();
        return admitted;
      });
      expect(await stopping.send({ eventId: "u2", text: "stop" })).toMatchObject({
        status: "ignored",
      });
      expect(stoppingScope).toHaveBeenCalledOnce();
      expect(await stopping.runsOf(task!.id)).toEqual([
        expect.objectContaining({ id: run!.id, status: "running" }),
      ]);
      expect(
        await database
          .selectFrom("threads")
          .select("inputQueuePaused")
          .where("id", "=", task!.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ inputQueuePaused: false });
      expect(
        await database
          .selectFrom("commands")
          .select("type")
          .where("threadId", "=", task!.id)
          .where("type", "in", ["thread.stop", "run.interrupt"])
          .execute(),
      ).toEqual([]);
      expect(await stopping.lines()).toEqual([]);
      // A first message whose sender is unlinked before it acts makes no task. One service at a
      // time, as in a Home: each takes any message waiting, and only this one's sender is unlinked.
      await stopping.service.close();
      const creating = await host(storeFixture, {}, "unlink-create");
      try {
        creating.raceNext(unlinked(creating));
        expect(await creating.send({ eventId: "u3", text: "Start" })).toMatchObject({
          status: "ignored",
        });
        expect(await creating.tasks()).toEqual([]);
        expect(await creating.lines()).toEqual([]);
      } finally {
        await creating.service.close();
      }
    } finally {
      await stopping.service.close();
      await storeFixture.close();
    }
  });
});
