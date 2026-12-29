import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import {
  createId,
  type AgentGrant,
  type RunId,
  type ThreadAccessMode,
  type ThreadId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  type OpensteerStore,
  stopAgent,
  resumeAgent,
  readTranscriptItem,
  agentStops,
  threadQueuedForAgent,
} from "@opensteer/database";
import {
  createStoreFixture,
  testContinuationIdentity,
  testModelSelection,
} from "@opensteer/database/test-support/store";
import { startPersonalQueuedRunFixture } from "@opensteer/database/test-support/personal-run";
import { CommandService, KeyedAdmissionQueue } from "@opensteer/orchestration";
import type { PendingAgentEvent } from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkService } from "../agent-work/agent-work-service.js";
import { ThreadService } from "../threads/thread-service.js";
import type { ConnectionCaller } from "./agent-caller.js";
import { idempotencyKey, operationId } from "./operations.js";
import { ProductToolHandlers } from "./handlers/product.js";

const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);
type Fixture = Awaited<ReturnType<typeof createStoreFixture>>;
type Started = Awaited<ReturnType<Fixture["startRunFixture"]>>;
type Delegated = Awaited<ReturnType<OpensteerStore["delegateThread"]>>;

integration("Task Stop", () => {
  let fixture: Fixture;
  let commands: CommandService;
  let admission: KeyedAdmissionQueue;
  beforeEach(async () => {
    fixture = await createStoreFixture();
    admission = new KeyedAdmissionQueue({
      maxInFlight: 4,
      maxQueuedBytes: 65_536,
      maxQueuedCommands: 50,
    });
    commands = new CommandService({
      store: fixture.store,
      admission,
      onExecutionQueued: () => {},
    });
  });
  afterEach(async () => fixture.close());

  const delegateInput = (
    f: Started,
    origin: Parameters<OpensteerStore["delegateThread"]>[0]["origin"],
    idempotencyKey: string,
    topLevel = false,
  ) => ({
    accessMode: "auto" as const,
    createdBy: f.userId,
    environmentId: f.environmentId,
    harnessInstanceId: f.harnessInstance.id,
    modelSelection: testModelSelection,
    origin,
    idempotencyKey,
    task: [{ type: "text" as const, text: idempotencyKey }],
    title: idempotencyKey,
    topLevel,
  });
  const runOrigin = (run: { readonly id: RunId; readonly threadId: ThreadId }) => ({
    kind: "run" as const,
    parentRunId: run.id,
    parentThreadId: run.threadId,
  });

  function delegate(
    f: Started,
    source: { readonly id: RunId; readonly threadId: ThreadId },
    key: string,
    topLevel?: boolean,
  ) {
    return commands.delegateThread(delegateInput(f, runOrigin(source), key, topLevel));
  }

  function runEvent<T extends PendingAgentEvent>(
    f: Started,
    event: Omit<T, "emittedAt" | "environmentId">,
    runnerBootId = f.runnerBootId,
  ) {
    return fixture.store.commitRunnerEvent({
      event: { ...event, environmentId: f.environmentId, emittedAt: new Date().toISOString() } as T,
      environmentId: f.environmentId,
      runnerBootId,
      runnerId: f.runnerId,
    });
  }

  async function startWorker(f: Started, worker: Delegated) {
    await fixture.store.claimCommand(worker.command.id, "worker-dispatcher");
    const binding = await fixture.store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: f.harnessInstance.id,
      leaseTokenHash: worker.run.id,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId: worker.run.id,
      threadId: worker.thread.id,
    });
    await runEvent(f, {
      bindingGeneration: binding.bindingGeneration,
      type: "run.started",
      ordinal: 0,
      runId: worker.run.id,
      threadId: worker.thread.id,
      data: { status: "running" },
    });
    return binding.bindingGeneration;
  }

  const finish = (f: Started, run = f.run, bindingGeneration = f.bindingGeneration) =>
    runEvent(f, {
      bindingGeneration,
      type: "run.completed",
      ordinal: 1,
      runId: run.id,
      threadId: run.threadId,
      data: { status: "completed" },
    });

  function stop(f: Started, idempotencyKey = "task-stop") {
    return commands.stopTask({
      type: "thread.stop",
      threadId: f.threadId,
      idempotencyKey,
      requestedBy: f.userId,
      subject: { kind: "person" },
      authoritySource: { kind: "user-session", userId: f.userId },
    });
  }

  const paused = async (threadId: ThreadId) =>
    (
      await fixture.database
        .selectFrom("threads")
        .select("inputQueuePaused")
        .where("id", "=", threadId)
        .executeTakeFirstOrThrow()
    ).inputQueuePaused;

  const status = async (runId: RunId) =>
    (
      await fixture.database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", runId)
        .executeTakeFirstOrThrow()
    ).status;

  async function connect(
    f: Started,
    grant: AgentGrant,
    accessMode: ThreadAccessMode = "full-access",
  ): Promise<ConnectionCaller> {
    const connections = new AgentConnectionStore(fixture.database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Fixture",
      clientName: "Test client",
      accessMode,
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant,
    });
    await connections.connect(connection.id, { accessHash: randomUUID() });
    return {
      kind: "connection",
      key: `connection:${connection.id}`,
      connectionId: connection.id,
      grant,
      grantRevision: 1,
      userId: f.userId,
      accessMode,
    };
  }

  it("stops the live grandchild of an idle parent and replays the same receipt", async () => {
    const f = await fixture.startRunFixture("root");
    const child = await delegate(f, f.run, "child", true);
    expect(child.thread.parentThreadId).toBeNull();
    const childBinding = await startWorker(f, child);
    const grandchild = await delegate(f, child.run, "grandchild");
    await finish(f, child.run, childBinding);
    await finish(f);

    const first = await stop(f);
    expect(first).toEqual({
      interruptedRunIds: [grandchild.run.id],
      stopRequested: false,
      wasDuplicate: false,
    });
    for (const id of [f.threadId, child.thread.id, grandchild.thread.id])
      expect(await paused(id)).toBe(true);
    expect(await status(grandchild.run.id)).toBe("interrupted");
    expect(await stop(f)).toEqual({ ...first, wasDuplicate: true });
    expect(
      await fixture.database
        .selectFrom("delegations")
        .select(["status", "resultRunId", "resultText"])
        .where("id", "=", grandchild.assignment.id)
        .executeTakeFirst(),
    ).toEqual({
      status: "cancelled",
      resultRunId: grandchild.run.id,
      resultText: "The task was stopped.",
    });
  });

  it("tells an agent that hands more work to a helper the person stopped what lets it go on", async () => {
    const f = await fixture.startRunFixture("root");
    const child = await delegate(f, f.run, "child");
    await commands.stopTask({
      type: "thread.stop",
      threadId: child.thread.id,
      idempotencyKey: "stop-helper",
      requestedBy: f.userId,
      subject: { kind: "person" },
      authoritySource: { kind: "user-session", userId: f.userId },
    });
    const goOn = () =>
      commands.delegateThread({
        ...delegateInput(f, runOrigin(f.run), "go-on"),
        threadId: child.thread.id,
      });
    await expect(goOn()).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("opensteer_task_resume"),
    });
    expect(await paused(child.thread.id)).toBe(true);
    await fixture.store.resumeThreadInputQueue({
      threadId: child.thread.id,
      idempotencyKey: "release-helper",
      requestedBy: f.userId,
    });
    expect((await goOn()).thread.id).toBe(child.thread.id);
  });

  it("reaches a top-level worker handed out from Voice and leaves the conversation queue open", async () => {
    const f = await fixture.startRunFixture("voice-origin");
    await fixture.database
      .updateTable("threads")
      .set({ purpose: "voice" })
      .where("id", "=", f.threadId)
      .execute();
    const voice = await delegate(f, f.run, "voice-delegated");
    expect(voice.thread.parentThreadId).toBeNull();
    await finish(f);
    expect(await stop(f)).toEqual({
      interruptedRunIds: [voice.run.id],
      stopRequested: false,
      wasDuplicate: false,
    });
    expect(await paused(f.threadId)).toBe(false);
    expect(await paused(voice.thread.id)).toBe(true);
  });

  it("stops trigger-origin workers while the automation keeps running", async () => {
    const f = await fixture.startRunFixture("trigger-origin");
    const runWorker = await delegate(f, f.run, "run-delegated");
    const occurrence = await fixture.startTriggerOccurrence(f, "automation");
    const triggered = await commands.delegateThread(
      delegateInput(
        f,
        {
          kind: "trigger",
          occurrenceId: occurrence.id,
          parentThreadId: f.threadId,
        },
        "trigger-delegated",
      ),
    );
    await finish(f);

    expect(await stop(f)).toEqual({
      interruptedRunIds: [runWorker.run.id, triggered.run.id].sort(),
      stopRequested: false,
      wasDuplicate: false,
    });
    expect(await paused(f.threadId)).toBe(true);
    expect(await paused(runWorker.thread.id)).toBe(true);
    expect(await paused(triggered.thread.id)).toBe(true);
    expect(
      await fixture.database
        .selectFrom("triggerOccurrences")
        .select("status")
        .where("id", "=", occurrence.id)
        .executeTakeFirst(),
    ).toEqual({ status: "running" });
  });

  it("re-admits the expanded scope when a delegation commits ahead of Stop", async () => {
    const f = await fixture.startRunFixture("concurrent");
    const hold = Promise.withResolvers<void>();
    const lock = admission.execute([`thread:${f.threadId}`], 1, () => hold.promise);
    const stopping = stop(f);
    void stopping.catch(() => undefined);
    let child;
    try {
      await vi.waitFor(() => expect(admission.queuedCommands).toBe(1));
      child = await fixture.store.delegateThread(delegateInput(f, runOrigin(f.run), "racer"));
    } finally {
      hold.resolve();
      await lock;
    }
    expect(await stopping).toMatchObject({
      interruptedRunIds: [f.run.id, child.run.id].sort(),
      stopRequested: true,
    });
    expect(await paused(child.thread.id)).toBe(true);
    expect(await status(child.run.id)).toBe("interrupted");
  });

  it("leaves an offline worker's stop unconfirmed until there is terminal evidence", async () => {
    const f = await fixture.startRunFixture("offline-parent");
    const child = await delegate(f, f.run, "offline-child");
    const bindingGeneration = await startWorker(f, child);
    await runEvent(f, {
      type: "run.phase",
      ordinal: 1,
      bindingGeneration,
      runId: child.run.id,
      threadId: child.thread.id,
      data: { phase: "background" },
    });
    await finish(f);

    const stopped = await stop(f);
    expect(stopped).toMatchObject({ interruptedRunIds: [child.run.id], stopRequested: true });
    expect(
      await fixture.database
        .selectFrom("runs")
        .select(["status", "stopConfirmedAt"])
        .where("id", "=", child.run.id)
        .executeTakeFirst(),
    ).toEqual({
      status: "running",
      stopConfirmedAt: null,
    });
    const control = await fixture.database
      .selectFrom("commands")
      .select(["id", "status"])
      .where("type", "=", "run.interrupt")
      .where("runId", "=", child.run.id)
      .executeTakeFirstOrThrow();
    expect(control.status).toBe("pending");
    expect(await stop(f)).toEqual({ ...stopped, wasDuplicate: true });
    expect(
      await fixture.database
        .selectFrom("commands")
        .select("id")
        .where("type", "=", "run.interrupt")
        .where("runId", "=", child.run.id)
        .execute(),
    ).toEqual([{ id: control.id }]);
  });

  it.each(["steer", "recovery"] as const)(
    "stops the rest of the tree and suppresses an in-progress %s replacement",
    async (mode) => {
      const f = await fixture.startRunFixture("replacement-root");
      const worker = await delegate(f, f.run, "replacement-worker");
      const sibling = await delegate(f, f.run, "sibling");
      const bindingGeneration = await startWorker(f, worker);
      const attempt = await fixture.database
        .selectFrom("runAttempts")
        .select("id")
        .where("runId", "=", worker.run.id)
        .where("bindingGeneration", "=", bindingGeneration)
        .executeTakeFirstOrThrow();
      await fixture.database
        .updateTable("runs")
        .set({
          finishIntent: {
            attemptId: attempt.id,
            bindingGeneration,
            completedAt: new Date().toISOString(),
            mode,
            outcome: "interrupted",
            replyMessageId: null,
            ...(mode === "steer"
              ? {
                  statement: {
                    ordinal: 1,
                    runnerId: f.runnerId,
                    runnerBootId: f.runnerBootId,
                    digest: "01".repeat(32),
                  },
                }
              : { requestCancellationReason: "process-lost" }),
          },
        })
        .where("id", "=", worker.run.id)
        .execute();
      if (mode === "recovery")
        await fixture.database
          .updateTable("commands")
          .set({ status: "unknown" })
          .where("id", "=", worker.command.id)
          .execute();
      await finish(f);

      const receipt = await stop(f);
      expect(receipt).toEqual({
        interruptedRunIds: [worker.run.id, sibling.run.id].sort(),
        unconfirmedRunIds: [worker.run.id],
        stopRequested: true,
        wasDuplicate: false,
      });
      expect(await paused(worker.thread.id)).toBe(true);
      expect(await status(sibling.run.id)).toBe("interrupted");
      expect(await status(worker.run.id)).toBe("running");

      await fixture.store.drainRunFinish(worker.run.id);
      expect(await status(worker.run.id)).toBe("interrupted");
      expect(
        await fixture.database
          .selectFrom("commands")
          .select("id")
          .where("runId", "=", worker.run.id)
          .where("type", "=", "run.execute")
          .where("status", "=", "pending")
          .execute(),
      ).toEqual([]);
      if (mode === "recovery")
        await expect(
          fixture.database
            .selectFrom("commands")
            .select("status")
            .where("id", "=", worker.command.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({ status: "unknown" });
      expect(await stop(f)).toEqual({ ...receipt, wasDuplicate: true });
    },
  );

  it("has the same receipt and queue effects for a hidden branch and an absent branch", async () => {
    const f = await fixture.startRunFixture("hidden-root");
    const hidden = await delegate(f, f.run, "hidden");
    const hiddenBinding = await startWorker(f, hidden);
    const grandchild = await delegate(f, hidden.run, "otherwise-visible-grandchild");
    await finish(f, hidden.run, hiddenBinding);
    await finish(f);
    const empty = await fixture.createRunFixture("absent-root");
    const grant = { scope: "selected", tasks: true, resources: [] } as const;
    const caller = await connect(f, grant);
    const other = await connect(f, grant);
    await fixture.database
      .updateTable("threads")
      .set({ originConnectionId: caller.connectionId })
      .where("id", "in", [f.threadId, empty.threadId, grandchild.thread.id])
      .execute();
    await fixture.database
      .updateTable("threads")
      .set({ originConnectionId: other.connectionId })
      .where("id", "=", hidden.thread.id)
      .execute();

    const asAgent = (threadId: ThreadId) =>
      commands.stopTask({
        type: "thread.stop",
        threadId,
        idempotencyKey: `stop:${threadId}`,
        requestedBy: f.userId,
        subject: { kind: "connection", agentConnectionId: caller.connectionId },
        authoritySource: { kind: "mcp", callerKey: caller.key },
      });
    expect(await asAgent(f.threadId)).toEqual(await asAgent(empty.threadId));
    expect(await paused(f.threadId)).toBe(true);
    expect(await paused(empty.threadId)).toBe(true);
    expect(await paused(hidden.thread.id)).toBe(false);
    expect(await paused(grandchild.thread.id)).toBe(false);
    expect(await status(grandchild.run.id)).toBe("queued");
  });

  it("leaves a reachable worker above the interrupt mode ceiling running", async () => {
    const f = await fixture.startRunFixture("limited-root");
    const worker = await delegate(f, f.run, "stronger-worker");
    await startWorker(f, worker);
    await finish(f);
    await fixture.database
      .updateTable("threads")
      .set({ accessMode: "approval-required" })
      .where("id", "=", f.threadId)
      .execute();
    const caller = await connect(f, { scope: "everything" }, "approval-required");
    // The task is the agent's own. The worker stays the person's, at its stronger mode.
    await fixture.database
      .updateTable("threads")
      .set({ originConnectionId: caller.connectionId })
      .where("id", "=", f.threadId)
      .execute();

    expect(
      await commands.stopTask({
        type: "thread.stop",
        threadId: f.threadId,
        idempotencyKey: "mode-ceiling",
        requestedBy: f.userId,
        subject: { kind: "connection", agentConnectionId: caller.connectionId },
        authoritySource: { kind: "mcp", callerKey: caller.key },
      }),
    ).toEqual({ interruptedRunIds: [], stopRequested: false, wasDuplicate: false });
    expect(await paused(f.threadId)).toBe(true);
    expect(await paused(worker.thread.id)).toBe(false);
    expect(await status(worker.run.id)).toBe("running");
  });

  async function connectedTask(personal = false) {
    const f = await fixture.startRunFixture(randomUUID());
    const caller = await connect(f, { scope: "everything" });
    const { connectionId, userId } = caller;
    const { database, store } = fixture;
    if (!personal)
      await database
        .updateTable("threads")
        .set({ originConnectionId: connectionId })
        .where("id", "=", f.threadId)
        .execute();
    if (!personal)
      await database.updateTable("runs").set({ connectionId }).where("id", "=", f.run.id).execute();
    const service = new ThreadService({ store, commands } as unknown as ThreadService["options"]);
    return {
      f,
      service,
      connectionId,
      send: (source: Parameters<OpensteerStore["enqueueThreadInput"]>[0]["source"]) =>
        store.enqueueThreadInput({
          threadId: f.threadId,
          requestedBy: userId,
          policy: "queue",
          source,
          content: [{ type: "text", text: "Continue" }],
          idempotencyKey: randomUUID(),
        }),
      starter: { kind: "connection", connectionId } as const,
      target: { threadId: f.threadId, requestedBy: userId },
      stopAll: async () => {
        const stop = await stopAgent(database, { connectionId, userId });
        await service.stopTasksWith(userId, "stop", stop);
      },
      resume: () => resumeAgent(database, { connectionId, userId }),
      runs: (threadId = f.threadId) =>
        database
          .selectFrom("runs")
          .select(["connectionId", "status"])
          .where("threadId", "=", threadId)
          .orderBy("runOrdinal")
          .execute(),
    };
  }

  it("interrupts the agent's run in a personal task without pausing the task", async () => {
    const { f, send, starter, stopAll, runs, connectionId } = await connectedTask(true);
    await finish(f);
    const first = await send(starter);
    expect(first.run?.id).toBeTruthy();
    expect(await fixture.store.activeAgentTasks(f.userId, [connectionId])).toEqual([f.threadId]);
    await stopAll();
    expect(await paused(f.threadId)).toBe(false);
    expect((await runs()).at(-1)?.status).toBe("interrupted");
    expect((await send({ kind: "human" })).run).not.toBeNull();
  });

  it("removes the agent's waiting message from a personal task and leaves the person's turn alone", async () => {
    const { f, send, starter, stopAll, runs } = await connectedTask(true);
    const old = await send(starter);
    await send({ kind: "human" });
    await stopAll();
    expect(await status(f.run.id)).toBe("running");
    await finish(f);
    expect((await runs()).at(-1)).toEqual({ connectionId: null, status: "queued" });
    expect(
      await fixture.database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", old.message.id)
        .executeTakeFirst(),
    ).toEqual({ state: "cancelled" });
  });

  it("drops the agent's older input before the person's message is released", async () => {
    const { f, send, starter, stopAll, resume } = await connectedTask();
    await send(starter);
    await finish(f);
    await send(starter);
    await stopAll();
    const own = await send({ kind: "human" });
    await resume();
    expect(
      await fixture.database
        .selectFrom("runs")
        .select("seedInputId")
        .where("threadId", "=", f.threadId)
        .where("status", "=", "queued")
        .execute(),
    ).toEqual([{ seedInputId: own.message.id }]);
  });

  it("stops two agents with messages on the same tasks while another run starts", async () => {
    const a = await connectedTask(true);
    const b = await connectedTask(true);
    const other = await connectedTask(true);
    await finish(other.f);
    for (const task of [a, b]) {
      await task.send(a.starter);
      await task.send(b.starter);
    }
    const [, , starting] = await Promise.all([
      a.stopAll(),
      b.stopAll(),
      other.send({ kind: "human" }),
    ]);
    expect(starting.run?.status).toBe("queued");
    await finish(a.f);
    await finish(b.f);
    for (const task of [a, b]) expect(await task.runs()).toHaveLength(1);
  });

  it("recovers a Stop committed before the agent's waiting messages were withdrawn", async () => {
    const { f, service, send, starter, connectionId, resume, runs } = await connectedTask(true);
    await send(starter);
    await fixture.database
      .updateTable("agentConnections")
      .set({ stoppedAt: new Date() })
      .where("id", "=", connectionId)
      .execute();
    await service.recoverAgentStops(fixture.database);
    await resume();
    await finish(f);
    expect(await runs()).toHaveLength(1);
  });

  it("releases messages on two different tasks in one Resume", async () => {
    const a = await connectedTask();
    const b = await connectedTask();
    await finish(a.f);
    await finish(b.f);
    await fixture.database
      .updateTable("threads")
      .set({ originConnectionId: a.connectionId })
      .where("id", "=", b.f.threadId)
      .execute();
    await a.stopAll();
    for (const task of [a, b]) await task.send({ kind: "human" });
    await a.resume();
    for (const task of [a, b]) expect((await task.runs()).at(-1)?.status).toBe("queued");
  });

  it("finishes the sweep before a simultaneous Resume can let old work through", async () => {
    const { f, connectionId, service, send, starter, runs } = await connectedTask();
    await finish(f);
    await send(starter);
    await send(starter);
    const work = new AgentWorkService({ store: fixture.store });
    const owner = { ownerUserId: f.userId, connectionId };
    const stopping = work.stop({
      ...owner,
      sweep: (result) => service.stopTasksWith(f.userId, "stop", result),
    });
    const resuming = work.resume(owner);
    await Promise.all([stopping, resuming]);
    expect((await runs()).map((r) => r.status)).toEqual(["completed", "interrupted"]);
    await send(starter);
    expect((await runs()).at(-1)?.status).toBe("queued");
  });

  it("leaves task cleanup to Disconnect after the Stop commit", async () => {
    const { f, connectionId, service } = await connectedTask();
    const { database } = fixture;
    const stop = await stopAgent(database, { userId: f.userId, connectionId });
    await new AgentConnectionStore(database).revoke(f.userId, connectionId);
    await service.stopTasksWith(f.userId, "late", stop);
    expect(await paused(f.threadId)).toBe(false);
    expect(await agentStops(database, f.userId, [connectionId]).execute()).toMatchObject([
      { tasks: 0 },
    ]);
    expect(await stopAgent(database, { userId: f.userId, connectionId })).toMatchObject({
      stoppedAt: null,
    });
  });

  async function pluginTask(f: Started, runId: RunId) {
    const first = await connect(f, { scope: "everything" });
    const second = await connect(f, { scope: "everything" });
    const [child, parent] = [first.connectionId, second.connectionId].sort() as [
      typeof first.connectionId,
      typeof first.connectionId,
    ];
    const { database } = fixture;
    await database
      .updateTable("agentConnections")
      .set({
        parentConnectionId: parent,
        credential: null,
        pluginId: randomUUID(),
        pluginVersion: 1,
        pluginActivationGeneration: 1,
      })
      .where("id", "=", child)
      .execute();
    await database
      .updateTable("threads")
      .set({ originConnectionId: child })
      .where("id", "=", f.threadId)
      .execute();
    await database
      .updateTable("runs")
      .set({ connectionId: child })
      .where("id", "=", runId)
      .execute();
    return { child, parent };
  }

  it("does not count an independently stopped plugin again while its runner is away", async () => {
    const { f, service } = await connectedTask(true);
    const { database } = fixture;
    const { parent, child } = await pluginTask(f, f.run.id);
    for (const connectionId of [child, parent]) {
      const stopped = await stopAgent(database, { userId: f.userId, connectionId });
      await service.stopTasksWith(f.userId, "stop", stopped);
      expect(await status(f.run.id)).toBe("running");
    }
    const stops = await agentStops(database, f.userId, [parent, child]).execute();
    expect(stops.find((row) => row.id === child)?.tasks).toBe(1);
    expect(stops.find((row) => row.id === parent)?.tasks).toBe(0);
    expect(
      await database
        .selectFrom("commands")
        .select("id")
        .where("runId", "=", f.run.id)
        .where("type", "=", "run.interrupt")
        .execute(),
    ).toHaveLength(1);
  });

  it("attributes a plugin task to the parent even when the plugin sorts first at restart", async () => {
    const { f, service, send } = await connectedTask(true);
    await finish(f);
    const turn = await send({ kind: "human" });
    const { database } = fixture;
    const { parent } = await pluginTask(f, turn.run!.id);
    await stopAgent(database, { userId: f.userId, connectionId: parent });
    await service.recoverAgentStops(database);
    expect(await agentStops(database, f.userId, [parent]).execute()).toMatchObject([{ tasks: 1 }]);
  });

  it("does not count a task already paused with its background work already stopping", async () => {
    const { f, connectionId, stopAll } = await connectedTask();
    await finish(f);
    await fixture.database
      .updateTable("threads")
      .set({
        inputQueuePaused: true,
        inputQueuePausedBy: f.userId,
        backgroundWork: sql`'{"items":[{}],"stopping":true}'::jsonb`,
      })
      .where("id", "=", f.threadId)
      .execute();
    await stopAll();
    expect(await agentStops(fixture.database, f.userId, [connectionId]).execute()).toMatchObject([
      { tasks: 0 },
    ]);
  });

  it("does not let a delayed Stop reach a run started after Resume", async () => {
    const { f, connectionId, service, send, starter, resume, runs } = await connectedTask();
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const perform = fixture.store.stopTask.bind(fixture.store);
    const delayed = vi.spyOn(fixture.store, "stopTask").mockImplementationOnce(async (...args) => {
      pending.resolve();
      await release.promise;
      return perform(...args);
    });
    const stopped = await stopAgent(fixture.database, { userId: f.userId, connectionId });
    const sweep = service.stopTasksWith(f.userId, "late", stopped);
    try {
      await pending.promise;
      await resume();
      await finish(f);
      await send(starter);
    } finally {
      release.resolve();
      await sweep;
      delayed.mockRestore();
    }
    expect((await runs()).at(-1)?.status).toBe("queued");
    expect(await paused(f.threadId)).toBe(false);
  });

  it("keeps a message written after Stop but before the sweep", async () => {
    const { f, connectionId, service, send, starter, resume, runs } = await connectedTask();
    await finish(f);
    await send(starter);
    const stopped = await stopAgent(fixture.database, { userId: f.userId, connectionId });
    await send({ kind: "human" });
    await service.stopTasksWith(f.userId, "sweep", stopped);
    await resume();
    expect((await runs()).map(({ status }) => status)).toEqual([
      "completed",
      "interrupted",
      "queued",
    ]);
  });

  it("recovers after Stop committed before the sweep and after Resume before queue refresh", async () => {
    const { f, connectionId, service, send, starter, runs } = await connectedTask();
    await finish(f);
    await send(starter);
    await stopAgent(fixture.database, { userId: f.userId, connectionId });
    await service.recoverAgentStops(fixture.database);
    expect((await runs()).at(-1)?.status).toBe("interrupted");
    await send({ kind: "human" });
    await fixture.database
      .updateTable("agentConnections")
      .set({ stoppedAt: null })
      .where("id", "=", connectionId)
      .execute();
    await service.recoverAgentStops(fixture.database);
    await service.recoverAgentStops(fixture.database);
    expect((await runs()).map(({ status }) => status)).toEqual([
      "completed",
      "interrupted",
      "queued",
    ]);
  });

  it("shows what an interrupted task is waiting for until Resume", async () => {
    const { f, send, starter, stopAll, resume } = await connectedTask();
    const queued = async () =>
      (
        await fixture.database
          .selectFrom("threads")
          .select(threadQueuedForAgent.as("label"))
          .where("id", "=", f.threadId)
          .executeTakeFirstOrThrow()
      ).label;
    await finish(f);
    await send(starter);
    await stopAll();
    expect(await queued()).toBeNull();
    await send({ kind: "human" });
    expect(await queued()).toBe("Fixture");
    await resume();
    expect(await queued()).toBeNull();
  });

  it("respects withdrawal and a separate task Stop before Resume", async () => {
    const { f, send, stopAll, resume, target, runs } = await connectedTask();
    await finish(f);
    await stopAll();
    const first = await send({ kind: "human" });
    await fixture.store.cancelThreadInput({
      ...target,
      messageId: first.message.id,
      idempotencyKey: "withdraw",
    });
    await resume();
    expect(await runs()).toHaveLength(1);
    await stopAll();
    await send({ kind: "human" });
    await stop(f);
    await resume();
    expect(await paused(f.threadId)).toBe(true);
    expect(await runs()).toHaveLength(1);
  });

  it("says who disconnected when a person's message was waiting at Stop", async () => {
    const { f, send, stopAll, connectionId } = await connectedTask();
    await finish(f);
    await stopAll();
    const own = await send({ kind: "human" });
    const { store, database } = fixture;
    await new AgentConnectionStore(database).revoke(f.userId, connectionId);
    await store.driveConnectionCleanups({ stopper: { stop: async () => undefined } });
    expect(
      await readTranscriptItem(database, {
        viewerId: f.userId,
        scope: { kind: "thread", threadId: f.threadId },
        itemId: own.message.id,
      }),
    ).toMatchObject({
      kind: "item",
      item: { delivery: { status: "failed", reason: "Not sent. Fixture is no longer connected." } },
    });
  });

  it("stops a task the person wrote in and its resting middle task before the last child returns", async () => {
    const { f, connectionId, stopAll, resume, runs } = await connectedTask();
    const child = await delegate(f, f.run, "middle");
    const generation = await startWorker(f, child);
    const last = await delegate(f, child.run, "last");
    await finish(f, child.run, generation);
    const ids = [f.threadId, child.thread.id, last.thread.id];
    expect(await fixture.store.activeAgentTasks(f.userId, [connectionId])).toEqual([...ids].sort());
    await stopAll();
    expect(await status(last.run.id)).toBe("interrupted");
    const stopped = () => agentStops(fixture.database, f.userId, [connectionId]).execute();
    expect(await stopped()).toEqual([{ id: connectionId, tasks: 3, automations: false }]);
    await resume();
    expect(await stopped()).toEqual([]);
    for (const id of ids) expect(await paused(id)).toBe(true);
    expect(await runs(child.thread.id)).toHaveLength(1);
  });

  it("cancels the scheduled return at the limit and waits for a message after Resume", async () => {
    const { f, stopAll, resume, runs, send, starter, target } = await connectedTask();
    await finish(f);
    await fixture.database
      .updateTable("threads")
      .set({
        inputQueuePaused: true,
        limitRecovery: sql`${JSON.stringify({ runId: f.run.id, autoResume: true, resetAt: new Date().toISOString() })}::jsonb`,
      })
      .where("id", "=", f.threadId)
      .execute();
    await stopAll();
    await expect(send(starter)).rejects.toMatchObject({ reason: "agent-stopped" });
    const other = await connect(f, { scope: "everything" });
    await expect(
      send({ kind: "connection", connectionId: other.connectionId }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const own = await fixture.startRunFixture("personal");
    await expect(send({ kind: "agent", runId: own.run.id })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      fixture.store.resumeThreadInputQueue({ ...target, idempotencyKey: "release" }),
    ).rejects.toMatchObject({ reason: "agent-stopped" });
    await resume();
    expect(await paused(f.threadId)).toBe(true);
    expect((await fixture.store.getThreadForOwner(f.threadId, f.userId))?.limitRecovery).toBeNull();
    expect(await runs()).toHaveLength(1);
    expect((await send(starter)).run).not.toBeNull();
  });

  it("keeps a task's own Stop when its starter writes again", async () => {
    const { f, send, starter } = await connectedTask();
    await finish(f);
    await stop(f);
    await send(starter);
    expect(await paused(f.threadId)).toBe(true);
  });

  it.each([
    ["still held from the agent's Stop", false],
    ["at rest after its starter had it go on", true],
  ])("keeps the person's Stop of the task above for a worker %s", async (_name, wentOn) => {
    const { f, connectionId, stopAll, resume } = await connectedTask();
    const write = (threadId: ThreadId) =>
      fixture.store.enqueueThreadInput({
        threadId,
        requestedBy: f.userId,
        policy: "queue",
        source: { kind: "connection", connectionId },
        content: [{ type: "text", text: "Continue" }],
        idempotencyKey: randomUUID(),
      });
    const worker = await delegate(f, f.run, "worker");
    const generation = await startWorker(f, worker);
    await delegate(f, worker.run, "helper");
    await finish(f, worker.run, generation);
    await stopAll();
    await resume();
    if (wentOn) {
      await write(worker.thread.id);
      expect(await paused(worker.thread.id)).toBe(false);
      const next = await fixture.database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", worker.thread.id)
        .where("status", "=", "queued")
        .executeTakeFirstOrThrow();
      const { bindingGeneration } = await startPersonalQueuedRunFixture(
        fixture.store,
        next.id,
        f.runnerBootId,
      );
      await finish(f, { ...worker.run, id: next.id }, bindingGeneration);
    }

    await stop(f);
    const { payload } = await fixture.database
      .selectFrom("commands")
      .select("payload")
      .where("threadId", "=", f.threadId)
      .where("type", "=", "thread.stop")
      .orderBy("createdAt", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(payload).toMatchObject({
      edges: expect.arrayContaining([expect.objectContaining({ childThreadId: worker.thread.id })]),
    });
    expect(await paused(worker.thread.id)).toBe(true);

    await write(f.threadId);
    expect(await paused(f.threadId)).toBe(true);
    await write(worker.thread.id);
    expect(await paused(worker.thread.id)).toBe(true);
  });

  it("refuses a new answer and fences one already on its way before the task sweep", async () => {
    const { f, connectionId, target } = await connectedTask();
    const { store, database } = fixture;
    const first = createId("request"),
      second = createId("request");
    for (const id of [first, second]) await fixture.openLiveRequest(f, id);
    const answer = async (requestId: typeof first) =>
      store.enqueueRunnerControl({
        ...target,
        requestId,
        type: "request.respond",
        runId: f.run.id,
        idempotencyKey: requestId,
        expectedRevision: (await store.requests.revision(requestId))!,
        response: { kind: "choice", optionId: "allow" },
        sealedResponse: {
          envelope: Buffer.from("answer"),
          keyVersion: 1,
          requestFingerprint: requestId,
        },
      });
    const { command } = await answer(first);
    await store.claimCommand(command.id, "answers");
    const sent = vi.fn();
    await expect(
      store.dispatchRequestResponse(command.id, async (_ack, enqueue) => {
        await stopAgent(database, { connectionId, userId: f.userId });
        await enqueue(sent);
      }),
    ).rejects.toMatchObject({ reason: "agent-stopped" });
    expect(sent).not.toHaveBeenCalled();
    await expect(answer(second)).rejects.toMatchObject({ reason: "agent-stopped" });
  });

  it("holds the person's message through Stop and starts it under the original connection on Resume", async () => {
    const { f, connectionId, stopAll, resume, runs, send, starter, target } = await connectedTask();
    await finish(f);
    const { command } = await send(starter);
    // Even before the sweep reaches this turn a dispatcher can no longer take it.
    await stopAgent(fixture.database, { connectionId, userId: f.userId });
    expect(await fixture.store.claimCommand(command!.id, "dispatch")).toBeNull();
    await stopAll();
    expect(await paused(f.threadId)).toBe(true);
    await send({ kind: "human" });
    expect(await runs()).toHaveLength(2);
    expect(
      (await fixture.store.getThreadInputQueue(target)).items.map(
        ({ input }) => input.waitingReason,
      ),
    ).toEqual(["Resume Fixture to go on."]);
    await resume();
    expect(await runs()).toEqual([
      { connectionId, status: "completed" },
      { connectionId, status: "interrupted" },
      { connectionId, status: "queued" },
    ]);
  });

  it("uses task Stop through the MCP door when the parent has no active Run", async () => {
    const f = await fixture.startRunFixture("mcp-parent");
    const child = await delegate(f, f.run, "mcp-child");
    await finish(f);
    const caller = await connect(f, { scope: "everything" });
    const threads = new ThreadService({
      store: fixture.store,
      commands,
      runners: {} as never,
      placeContext: {} as never,
      browser: {} as never,
    });
    const handlers = new ProductToolHandlers({
      deploymentId: f.deploymentId,
      store: fixture.store,
      commands,
      threads,
    } as ConstructorParameters<typeof ProductToolHandlers>[0]);
    const call = {
      caller,
      input: { taskId: f.threadId },
      operationKey: "mcp-stop",
    };
    const result = await handlers.opensteer_task_interrupt(call);
    // The parent had no Run of its own: the singular field never names a descendant's.
    expect(result).toMatchObject({
      interruptedRunId: null,
      interruptedRunIds: [child.run.id],
    });
    expect(await handlers.opensteer_task_interrupt(call)).toEqual(result);
    expect(await paused(child.thread.id)).toBe(true);
    expect(await status(child.run.id)).toBe("interrupted");
  });
  it("uses the same MCP Stop receipt concurrently while the parent has an active Run", async () => {
    const f = await fixture.startRunFixture("active-mcp-parent");
    const child = await delegate(f, f.run, "active-mcp-child");
    const caller = await connect(f, { scope: "everything" });
    const threads = new ThreadService({
      store: fixture.store,
      commands,
      runners: {} as never,
      placeContext: {} as never,
      browser: {} as never,
    });
    const handlers = new ProductToolHandlers({
      deploymentId: f.deploymentId,
      store: fixture.store,
      commands,
      threads,
    } as ConstructorParameters<typeof ProductToolHandlers>[0]);
    const call = { caller, input: { taskId: f.threadId }, operationKey: "active-mcp-stop" };
    const [first, replay] = await Promise.all([
      handlers.opensteer_task_interrupt(call),
      handlers.opensteer_task_interrupt(call),
    ]);
    expect(first).toMatchObject({
      interruptedRunId: f.run.id,
      interruptedRunIds: [f.run.id, child.run.id].sort(),
    });
    expect(replay).toEqual(first);
    expect(await status(child.run.id)).toBe("interrupted");

    const legacy = await fixture.startRunFixture("legacy-mcp-target");
    const legacyCall = {
      ...call,
      input: { taskId: legacy.threadId },
      operationKey: "legacy-mcp-stop",
    };
    await threads.interrupt(caller, {
      type: "run.interrupt",
      threadId: legacy.threadId,
      runId: legacy.run.id,
      idempotencyKey: idempotencyKey(
        caller,
        operationId(caller, legacyCall.operationKey, "opensteer_task_interrupt"),
        "interrupt",
      ),
    });
    const legacyReceipt = await handlers.opensteer_task_interrupt(legacyCall);
    expect(legacyReceipt.interruptedRunId).toBe(legacy.run.id);
    expect(legacyReceipt).not.toHaveProperty("interruptedRunIds");
  });
});
