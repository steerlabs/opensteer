import { harnessUsageLimitFailureCode, ThreadIdSchema, type ThreadId } from "@opensteer/core";
import { ChannelStore, chatNotices, recordBackgroundReport } from "@opensteer/database";
import {
  autoArmUsageLimitRecovery,
  backfillUsageLimitResetAt,
} from "@opensteer/database/usage-limit-recovery";
import {
  createStoreFixture,
  pendingEvent,
  testContinuationIdentity,
  testMessagingRunnerId,
  testModelSelection,
} from "@opensteer/database/test-support/store";
import { describe, expect, it, vi } from "vitest";
import { lastService, serveMcp } from "../mcp/connection-caller.test-support.js";
import { ChannelService } from "./channel-service.js";

type Store = Awaited<ReturnType<typeof createStoreFixture>>;

async function host(
  storeFixture: Store,
  options: Parameters<Store["createBridgeFixture"]>[1],
  suffix: string,
) {
  const bridge = await storeFixture.createBridgeFixture(suffix, options);
  await serveMcp(storeFixture);
  const service = new ChannelService({
    channels: new ChannelStore(storeFixture.database),
    credentials: {} as never,
    relay: { connectedRunnerIds: () => [], deliveriesAvailable: () => undefined } as never,
    store: storeFixture.store,
    bridgeTools: () => ({
      callTool: async (...call: Parameters<NonNullable<typeof lastService>["callTool"]>) =>
        lastService!.callTool(...call),
    }),
    onError: (error) => {
      throw error;
    },
  });
  service.start();
  const commit = async (input: Parameters<typeof bridge.event>[0]) => {
    const committed = await service.handleRuntimeRequest(testMessagingRunnerId, {
      operation: "ingress.commit",
      payload: { connectionId: bridge.configured.connection.id, event: bridge.event(input) },
    } as never);
    return (committed as { ingressId: string }).ingressId;
  };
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
  const send = async (input: Parameters<typeof bridge.event>[0]) => settled(await commit(input));
  const tasks = () =>
    storeFixture.database
      .selectFrom("threads")
      .select(["id", "inputQueuePaused"])
      .where("originConnectionId", "=", bridge.bridge.id)
      .orderBy("createdAt")
      .execute();
  const taskById = (threadId: ThreadId) =>
    storeFixture.database
      .selectFrom("threads")
      .select(["id", "inputQueuePaused", "inputQueuePausedBy", "limitRecovery"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
  const runsOf = (threadId: string) =>
    storeFixture.database
      .selectFrom("runs")
      .select(["id", "status", "seedInputId"])
      .where("threadId", "=", ThreadIdSchema.parse(threadId))
      .orderBy("runOrdinal")
      .execute();
  const runSeedTexts = async (threadId: ThreadId) =>
    (
      await storeFixture.database
        .selectFrom("runs")
        .innerJoin("messages", "messages.id", "runs.seedInputId")
        .select("messages.content")
        .where("runs.threadId", "=", threadId)
        .orderBy("runs.runOrdinal")
        .execute()
    ).map(({ content }) => (content as { text: string }[])[0]!.text);
  const notices = async () =>
    (
      await storeFixture.database
        .selectFrom("bridgeDeliveries")
        .select("content")
        .where("bridgeId", "=", bridge.bridge.id)
        .where("kind", "=", "status")
        .orderBy("createdAt")
        .execute()
    )
      .map(({ content }) => (content as { text: string }[])[0]!.text)
      .filter((text) => !text.startsWith("The agent was stopped."));
  const stopInApp = async (threadId: ThreadId, key: string) => {
    const result = await storeFixture.store.stopTask(
      {
        type: "thread.stop",
        threadId,
        idempotencyKey: key,
        requestedBy: bridge.fixture.userId,
        subject: { kind: "person" },
        authoritySource: { kind: "user-session", userId: bridge.fixture.userId },
      },
      new Set([threadId]),
    );
    expect(result).not.toBeNull();
    return storeFixture.database
      .selectFrom("commands")
      .select(["id", "createdAt"])
      .where("threadId", "=", threadId)
      .where("idempotencyKey", "=", key)
      .executeTakeFirstOrThrow();
  };
  const resumeInApp = (threadId: ThreadId, key: string) =>
    storeFixture.store.resumeThreadInputQueue({
      threadId,
      idempotencyKey: key,
      requestedBy: bridge.fixture.userId,
    });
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
  return {
    ...bridge,
    service,
    send,
    tasks,
    taskById,
    runsOf,
    runSeedTexts,
    notices,
    stopInApp,
    resumeInApp,
    beginRun,
  };
}

describe("linked chat after stop", () => {
  it("starts a new Run for the owner after chat stop when nothing was waiting", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "owner-empty-stop");
    try {
      const t0 = Date.now() - 5_000;
      expect(
        await f.send({
          eventId: "o1",
          text: "Check the logs",
          occurredAt: new Date(t0).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [firstRun] = await f.runsOf(task!.id);
      const emit = await f.beginRun(firstRun!.id, task!.id, "o1");

      expect(
        await f.send({
          eventId: "o2",
          text: "stop",
          occurredAt: new Date(t0 + 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      await emit("run.interrupted", { status: "interrupted" });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);

      expect(
        await f.send({
          eventId: "o3",
          text: "Check errors only",
          occurredAt: new Date(t0 + 2_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);
      expect(await f.runSeedTexts(task!.id)).toEqual(["Check the logs", "Check errors only"]);
      expect(await f.notices()).toEqual([]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("starts a new Run for a colleague in an open channel after chat stop when nothing was waiting", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(
      storeFixture,
      { senders: "anyone", conversation: { id: "C-open-stop", name: "#open-stop" } },
      "colleague-empty-stop",
    );
    try {
      const t0 = Date.now() - 5_000;
      expect(
        await f.send({
          eventId: "c1",
          text: "Check the deploy",
          occurredAt: new Date(t0).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [firstRun] = await f.runsOf(task!.id);
      const emit = await f.beginRun(firstRun!.id, task!.id, "c1");

      expect(
        await f.send({
          eventId: "c2",
          text: "stop",
          occurredAt: new Date(t0 + 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      await emit("run.interrupted", { status: "interrupted" });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);

      expect(
        await f.send({
          eventId: "c3",
          externalUserId: "U-COLLEAGUE",
          displayName: "Alex",
          text: "Check the alerts too",
          occurredAt: new Date(t0 + 2_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);
      expect(await f.runSeedTexts(task!.id)).toEqual(["Check the deploy", "Check the alerts too"]);
      expect(await f.notices()).toEqual([]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("holds waiting messages on chat stop, notifies once, and runs all in order on Resume in Opensteer", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(
      storeFixture,
      { senders: "owner", conversation: { id: "C-wait-stop", name: "#wait-stop" } },
      "waiting-at-stop",
    );
    try {
      const t0 = Date.now() - 10_000;
      expect(
        await f.send({ eventId: "w1", text: "First step", occurredAt: new Date(t0).toISOString() }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [firstRun] = await f.runsOf(task!.id);
      const emitFirst = await f.beginRun(firstRun!.id, task!.id, "w1");

      expect(
        await f.send({
          eventId: "w2",
          text: "Second step",
          occurredAt: new Date(t0 + 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect(
        await f.send({
          eventId: "w3",
          text: "stop",
          occurredAt: new Date(t0 + 2_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      await emitFirst("run.interrupted", { status: "interrupted" });
      expect(await f.taskById(task!.id)).toMatchObject({
        inputQueuePaused: true,
        inputQueuePausedBy: f.fixture.userId,
      });
      expect(await f.runsOf(task!.id)).toHaveLength(1);

      expect(
        await f.send({
          eventId: "w4",
          text: "Third step",
          occurredAt: new Date(t0 + 3_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect(await f.notices()).toEqual([chatNotices.stopped]);

      expect(
        await f.send({
          eventId: "w5",
          text: "Fourth step",
          occurredAt: new Date(t0 + 4_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect(await f.notices()).toEqual([chatNotices.stopped]);

      await f.resumeInApp(task!.id, "resume-waiting");
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);
      expect(await f.runSeedTexts(task!.id)).toEqual(["First step", "Second step"]);

      const runs2 = await f.runsOf(task!.id);
      const emitSecond = await f.beginRun(runs2[1]!.id, task!.id, "w2");
      await emitSecond("run.completed", { status: "completed" });
      const runs3 = await f.runsOf(task!.id);
      const emitThird = await f.beginRun(runs3[2]!.id, task!.id, "w3");
      await emitThird("run.completed", { status: "completed" });
      expect(await f.runSeedTexts(task!.id)).toEqual([
        "First step",
        "Second step",
        "Third step",
        "Fourth step",
      ]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("holds a claimed message returned when the stopped Run ends, and notifies on the next chat message", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "claimed-at-stop");
    try {
      const t0 = Date.now() - 10_000;
      expect(
        await f.send({ eventId: "s1", text: "First step", occurredAt: new Date(t0).toISOString() }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [firstRun] = await f.runsOf(task!.id);
      const emit = await f.beginRun(firstRun!.id, task!.id, "s1");

      expect(
        await f.send({
          eventId: "s2",
          text: "Steered follow-up",
          occurredAt: new Date(t0 + 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      const queued = await storeFixture.database
        .selectFrom("threadInputs")
        .select("messageId")
        .where("threadId", "=", task!.id)
        .where("state", "=", "pending")
        .where("messageId", "!=", firstRun!.seedInputId)
        .executeTakeFirstOrThrow();

      // Steering a queued chat message from Opensteer puts it in state "claimed" until delivery.
      await storeFixture.store.steerThreadInput({
        threadId: task!.id,
        messageId: queued.messageId,
        expectedRunId: firstRun!.id,
        requestedBy: f.fixture.userId,
        idempotencyKey: "steer-claimed",
      });
      expect(
        await storeFixture.database
          .selectFrom("threadInputs")
          .select(["state", "runId"])
          .where("messageId", "=", queued.messageId)
          .executeTakeFirstOrThrow(),
      ).toMatchObject({ state: "claimed", runId: firstRun!.id });

      expect(
        await f.send({
          eventId: "s3",
          text: "stop",
          occurredAt: new Date(t0 + 2_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      await emit("run.interrupted", { status: "interrupted" });

      expect(
        await storeFixture.database
          .selectFrom("threadInputs")
          .select(["state", "runId"])
          .where("messageId", "=", queued.messageId)
          .executeTakeFirstOrThrow(),
      ).toMatchObject({ state: "pending", runId: null });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(true);
      expect(await f.runsOf(task!.id)).toHaveLength(1);

      expect(
        await f.send({
          eventId: "s4",
          text: "Next message",
          occurredAt: new Date(t0 + 3_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect(await f.notices()).toEqual([chatNotices.stopped]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("holds a message the person steered straight into the running reply from Opensteer", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "steered-at-stop");
    try {
      const t0 = Date.now() - 10_000;
      expect(
        await f.send({
          eventId: "p1",
          text: "First step",
          occurredAt: new Date(t0).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [firstRun] = await f.runsOf(task!.id);
      const emitFirst = await f.beginRun(firstRun!.id, task!.id, "p1");
      await emitFirst("run.completed", { status: "completed" });

      // The person goes on in Opensteer: only into a reply of their own can they steer a message.
      await storeFixture.store.enqueueThreadInput({
        content: [{ type: "text", text: "Go on" }],
        idempotencyKey: "own-turn",
        policy: "queue",
        requestedBy: f.fixture.userId,
        source: { kind: "human" },
        threadId: task!.id,
      });
      const ownRun = (await f.runsOf(task!.id)).at(-1)!;
      expect(ownRun.id).not.toBe(firstRun!.id);
      const emit = await f.beginRun(ownRun.id, task!.id, "own");

      const { message } = await storeFixture.store.enqueueThreadInput({
        content: [{ type: "text", text: "Steered from Opensteer" }],
        idempotencyKey: "steer-directly",
        policy: "steer",
        requestedBy: f.fixture.userId,
        source: { kind: "human" },
        threadId: task!.id,
      });
      const steered = await storeFixture.database
        .selectFrom("threadInputs")
        .select(["policy", "state"])
        .where("messageId", "=", message.id)
        .executeTakeFirstOrThrow();
      expect(steered.policy).toBe("steer");
      expect(["pending", "claimed"]).toContain(steered.state);

      expect(
        await f.send({
          eventId: "p2",
          text: "stop",
          occurredAt: new Date(t0 + 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      await emit("run.interrupted", { status: "interrupted" });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(true);
      expect(await f.runsOf(task!.id)).toHaveLength(2);

      expect(
        await f.send({
          eventId: "p3",
          text: "Next message",
          occurredAt: new Date(t0 + 2_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect(await f.runsOf(task!.id)).toHaveLength(2);
      expect(await f.notices()).toEqual([chatNotices.stopped]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("ignores a message sent before chat stop with chatNotices.late, and runs one with the exact same timestamp", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "late-before-chat-stop");
    try {
      const stopAt = Date.now() - 5_000;
      expect(
        await f.send({
          eventId: "l1",
          text: "Check the logs",
          occurredAt: new Date(stopAt - 3_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [firstRun] = await f.runsOf(task!.id);
      const emit = await f.beginRun(firstRun!.id, task!.id, "l1");

      expect(
        await f.send({ eventId: "l2", text: "stop", occurredAt: new Date(stopAt).toISOString() }),
      ).toMatchObject({ status: "adopted" });
      await emit("run.interrupted", { status: "interrupted" });

      expect(
        await f.send({
          eventId: "l3",
          text: "Sent before stop",
          occurredAt: new Date(stopAt - 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "ignored" });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect(await f.notices()).toEqual([chatNotices.late]);

      expect(
        await f.send({
          eventId: "l4",
          text: "Same timestamp as stop",
          occurredAt: new Date(stopAt).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);
      expect(await f.runSeedTexts(task!.id)).toEqual(["Check the logs", "Same timestamp as stop"]);
      expect(await f.notices()).toEqual([chatNotices.late]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("holds on Stop pressed in Opensteer even with nothing waiting, and says so once in the chat", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "app-stop-empty");
    try {
      expect(
        await f.send({
          eventId: "a1",
          text: "Check the build",
          occurredAt: new Date(Date.now() - 10_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [firstRun] = await f.runsOf(task!.id);
      const emit = await f.beginRun(firstRun!.id, task!.id, "a1");
      await emit("run.completed", { status: "completed" });

      const stop = await f.stopInApp(task!.id, "app-stop-empty-cmd");
      expect(await f.taskById(task!.id)).toMatchObject({
        inputQueuePaused: true,
        inputQueuePausedBy: f.fixture.userId,
      });

      expect(
        await f.send({
          eventId: "a2",
          text: "Sent after Opensteer stop",
          occurredAt: new Date(stop.createdAt.getTime() + 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect(await f.notices()).toEqual([chatNotices.stopped]);

      expect(
        await f.send({
          eventId: "a3",
          text: "Sent before Opensteer stop",
          occurredAt: new Date(stop.createdAt.getTime() - 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      expect(await f.notices()).toEqual([chatNotices.stopped]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it.each([
    { when: "is stopped with it", status: "interrupted" },
    { when: "ended just before, its result on the way", status: "completed" },
  ])("a sub-task that $when does not start the task again", async ({ status }) => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "subtask-after-stop");
    try {
      const t0 = Date.now() - 10_000;
      expect(
        await f.send({
          eventId: "d1",
          text: "Coordinate the work",
          occurredAt: new Date(t0).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [parentRun] = await f.runsOf(task!.id);
      const emitParent = await f.beginRun(parentRun!.id, task!.id, "d-parent");

      const child = await storeFixture.store.delegateThread({
        accessMode: "approval-required",
        createdBy: f.fixture.userId,
        environmentId: f.fixture.environmentId,
        harnessInstanceId: f.fixture.harnessInstance.id,
        idempotencyKey: "delegate-child",
        modelSelection: testModelSelection,
        origin: { kind: "run", parentRunId: parentRun!.id, parentThreadId: task!.id },
        task: [{ type: "text", text: "Inspect the worker" }],
        title: "Worker check",
      });
      const emitChild = await f.beginRun(child.run.id, child.thread.id, "d-child");
      // Finish the parent turn so only the delegated sub-task is still running when chat stops it.
      await emitParent("run.completed", { status: "completed" });
      if (status === "completed") await emitChild("run.completed", { status });

      expect(
        await f.send({
          eventId: "d2",
          text: "stop",
          occurredAt: new Date(t0 + 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      if (status === "interrupted") await emitChild("run.interrupted", { status });
      expect(await storeFixture.store.drainAssignmentReturn(child.assignment.id)).toBe("settled");

      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);
      expect(await f.runsOf(task!.id)).toHaveLength(1);

      expect(
        await f.send({
          eventId: "d3",
          text: "Try another plan",
          occurredAt: new Date(t0 + 2_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect((await f.taskById(task!.id)).inputQueuePaused).toBe(false);
      expect(await f.runSeedTexts(task!.id)).toEqual(["Coordinate the work", "Try another plan"]);
      expect(await f.notices()).toEqual([]);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it.each([false, true])(
    "goes on by itself once the end of a usage limit is known, unless the chat stopped it (%s)",
    async (stops) => {
      const storeFixture = await createStoreFixture();
      const f = await host(storeFixture, {}, `late-limit-${stops}`);
      try {
        const { database } = storeFixture;
        const t0 = Date.now() - 10_000;
        await storeFixture.store.notificationState.setUsageLimitRecoveryPolicy({
          userId: f.fixture.userId,
          policy: { autoResume: true },
        });
        await f.send({
          eventId: "l1",
          text: "Run the report",
          occurredAt: new Date(t0).toISOString(),
        });
        const [task] = await f.tasks();
        const [run] = await f.runsOf(task!.id);
        const emit = await f.beginRun(run!.id, task!.id, "l1");
        // The refusal does not say when the limit ends.
        await emit("run.failed", {
          status: "failed",
          code: harnessUsageLimitFailureCode,
          message: "Usage limit reached",
          retryable: false,
        });
        if (stops)
          expect(
            await f.send({
              eventId: "l2",
              text: "stop",
              occurredAt: new Date(t0 + 1_000).toISOString(),
            }),
          ).toMatchObject({ status: "adopted" });

        // The account's own reading does, after the Stop.
        expect(
          await backfillUsageLimitResetAt(database, {
            environmentId: f.fixture.environmentId,
            harnessInstanceId: f.fixture.harnessInstance.id,
            usage: {
              limitReached: false,
              observedAt: new Date().toISOString(),
              windows: [
                {
                  label: "5h",
                  resetsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
                  usedPercent: 100,
                },
              ],
            },
          }),
        ).toEqual([task!.id]);
        const { usageLimitResetAt } = await database
          .selectFrom("threads")
          .select("usageLimitResetAt")
          .where("id", "=", task!.id)
          .executeTakeFirstOrThrow();
        expect(
          await autoArmUsageLimitRecovery(database, {
            threadId: task!.id,
            runId: run!.id,
            resetAt: usageLimitResetAt!.toISOString(),
          }),
        ).toBe(!stops);
        if (stops) expect((await f.taskById(task!.id)).limitRecovery).toBeNull();
      } finally {
        await f.service.close();
        await storeFixture.close();
      }
    },
  );

  it("starts nothing for late news of work the chat stopped, and starts again for newer work", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "late-news-stop");
    try {
      const t0 = Date.now() - 10_000;
      await f.send({
        eventId: "n1",
        text: "Export it",
        occurredAt: new Date(t0).toISOString(),
      });
      const [task] = await f.tasks();
      const [first] = await f.runsOf(task!.id);
      const emit = await f.beginRun(first!.id, task!.id, "n1");
      await f.send({
        eventId: "n2",
        text: "stop",
        occurredAt: new Date(t0 + 1_000).toISOString(),
      });
      await emit("run.interrupted", { status: "interrupted" });
      const news = (runId: typeof first, text: string) =>
        recordBackgroundReport(storeFixture.database, [f.fixture.environmentId], {
          reportId: crypto.randomUUID(),
          threadId: task!.id,
          runId: runId!.id,
          text,
          wakes: true,
        });
      await news(first, "The first export is done.");
      expect(await f.runsOf(task!.id)).toHaveLength(1);
      // Kept for its next message, not lost.
      expect(
        await storeFixture.database
          .selectFrom("threadInputs")
          .select(["policy", "state"])
          .where("threadId", "=", task!.id)
          .where("idempotencyKey", "like", "background-work:%")
          .execute(),
      ).toEqual([{ policy: "report", state: "pending" }]);

      await f.send({
        eventId: "n3",
        text: "Export it again",
        occurredAt: new Date(t0 + 2_000).toISOString(),
      });
      const second = (await f.runsOf(task!.id))[1];
      const emitSecond = await f.beginRun(second!.id, task!.id, "n3");
      await emitSecond("run.completed", { status: "completed" });
      await news(second, "The second export is done.");
      expect(await f.runsOf(task!.id)).toHaveLength(3);
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });

  it("calls off a scheduled usage-limit recovery on chat stop, which nothing schedules anew", async () => {
    const storeFixture = await createStoreFixture();
    const f = await host(storeFixture, {}, "usage-limit-stop");
    try {
      const t0 = Date.now() - 10_000;
      expect(
        await f.send({
          eventId: "u1",
          text: "Run the report",
          occurredAt: new Date(t0).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      const [task] = await f.tasks();
      const [firstRun] = await f.runsOf(task!.id);
      const emit = await f.beginRun(firstRun!.id, task!.id, "u1");

      // A future usage-limit reset pauses the task with inputQueuePausedBy = null even with no waiting messages.
      const resetAt = new Date(Date.now() + 60_000).toISOString();
      await emit("run.failed", {
        status: "failed",
        code: harnessUsageLimitFailureCode,
        message: "Usage limit reached",
        retryable: false,
        usageLimitResetAt: resetAt,
      });
      expect(await f.taskById(task!.id)).toMatchObject({
        inputQueuePaused: true,
        inputQueuePausedBy: null,
      });

      await storeFixture.store.setThreadLimitRecovery({
        threadId: task!.id,
        runId: firstRun!.id,
        resetAt,
        autoResume: true,
        requestedBy: f.fixture.userId,
        idempotencyKey: "schedule-limit-recovery",
      });
      expect((await f.taskById(task!.id)).limitRecovery).toMatchObject({
        autoResume: true,
        runId: firstRun!.id,
      });

      expect(
        await f.send({
          eventId: "u2",
          text: "stop",
          occurredAt: new Date(t0 + 1_000).toISOString(),
        }),
      ).toMatchObject({ status: "adopted" });
      expect(await f.taskById(task!.id)).toMatchObject({
        inputQueuePaused: true,
        inputQueuePausedBy: f.fixture.userId,
        limitRecovery: null,
      });
    } finally {
      await f.service.close();
      await storeFixture.close();
    }
  });
});
