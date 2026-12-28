import { randomUUID } from "node:crypto";
import type { AgentGrant, RunId, ThreadAccessMode, ThreadId } from "@opensteer/core";
import { AgentConnectionStore, type OpensteerStore } from "@opensteer/database";
import {
  createStoreFixture,
  testContinuationIdentity,
  testModelSelection,
} from "@opensteer/database/test-support/store";
import { CommandService, KeyedAdmissionQueue } from "@opensteer/orchestration";
import type { PendingAgentEvent } from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
