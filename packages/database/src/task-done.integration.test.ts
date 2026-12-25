import {
  automationsPausedCause,
  automationsPausedText,
  TextMessageContentSchema,
  type ThreadId,
  type TriggerId,
} from "@opensteer/core";
import {
  createStoreFixture,
  testModelSelection,
  testContinuationIdentity,
  testRunnerDescriptor,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { jsonValue } from "./store-primitives.js";

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PendingRequestSchema, createId, type RunId } from "@opensteer/core";
import { type PendingAgentEvent } from "@opensteer/protocol";

import { afterAll, beforeEach, afterEach, describe, expect, it } from "vitest";
import { OpensteerStore } from "./index.js";
import { pauseAfterLock } from "./lock-race.test-support.js";
import { readTranscriptPage } from "./personal-sync-store.js";
import { TriggerStore } from "./trigger-store.js";
import { AutomationFailureStore, recordAutomationFailure } from "./automation-failure-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { AgentConnectionStore } from "./agent-connection-store.js";

/**
 * Stage 1 fault matrix, database side: every way a Stop, an answer, a steer or
 * a lease could slip past the authority that ended. Each scenario records its
 * outcome in `journeys.json`.
 */
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const modelSelection = testModelSelection;
const continuationIdentity = testContinuationIdentity;
const matrix: Record<string, unknown> = {};
const now = new Date();
integration.sequential("Shared task Done", () => {
  let context: StoreFixture;
  let database: StoreFixture["database"];
  let store: StoreFixture["store"];
  beforeEach(async () => {
    context = await createStoreFixture();
    database = context.database;
    store = context.store;
  });
  afterEach(async () => context.close());
  afterAll(async () => {
    const directory = "/tmp/opensteer-task-done";
    await mkdir(directory, {
      recursive: true,
    });
    const artifact = join(directory, "journeys.json");
    await writeFile(artifact, `${JSON.stringify(matrix, null, 2)}\n`);
    console.info(`Database fault matrix: ${artifact}`);
  });
  const taskChange = (threadId: ThreadId, sequence: string) =>
    database
      .selectFrom("clientChanges")
      .select("payload")
      .where("scopeKey", "=", "shell")
      .where("entityKind", "=", "task")
      .where("entityId", "=", threadId)
      .where("sequence", "=", sequence)
      .execute();
  async function connected(f: Pick<Fixture, "userId">, key: string) {
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${key}` });
    return { connection };
  }

  it("locks the connection before Runs when its Run marks a native task Done", async () => {
    const source = await context.startRunFixture("lineaged-done");
    const target = await fixture("native-done-target");
    const { connection } = await connected(source, "lineaged-done");
    await database
      .updateTable("runs")
      .set({ connectionId: connection.id })
      .where("id", "=", source.run.id)
      .execute();
    const result = await store.setThreadDone({
      threadId: target.thread.id,
      requestedBy: source.userId,
      actorRunId: source.run.id,
      idempotencyKey: "lineaged-native-done",
      done: true,
      admission: {
        action: "thread.write",
        bindingGeneration: source.bindingGeneration,
        environmentId: source.environmentId,
        requestFingerprint: "a".repeat(64),
        requestId: "lineaged-native-done",
        requestedBy: source.userId,
        runnerBootId: source.runnerBootId,
        runnerId: source.runnerId,
        runId: source.run.id,
        sourceThreadId: source.threadId,
        targetThreadIds: [target.thread.id],
      },
    });
    expect(result.thread.doneAt).not.toBeNull();
  });

  it.each(["queued", "starting", "running"] as const)(
    "stops %s work, freezes inputs and reopens before interrupt acknowledgement",
    async (status) => {
      const f = await fixture(status);
      const run =
        status === "running"
          ? await running(f, status)
          : status === "starting"
            ? await claim(f, status)
            : (await send(f, status)).run!;
      const steered =
        status === "running"
          ? await store.enqueueThreadInput({
              content: [
                {
                  type: "text",
                  text: "Steering being delivered",
                },
              ],
              idempotencyKey: "steer-before-done",
              policy: "steer",
              requestedBy: f.userId,
              source: {
                kind: "human",
              },
              threadId: f.thread.id,
            })
          : null;
      if (steered?.command) await store.claimCommand(steered.command.id, "steer-dispatcher");
      const request = status === "running" ? await openRequest(f, run, 1) : null;
      const queued = await send(f, "follow-up");
      const done = await setDone(f, true, "done");
      expect(done.thread.doneAt).not.toBeNull();
      expect(done.thread.inputQueuePaused).toBe(false);
      expect(
        await database
          .selectFrom("threadInputs")
          .selectAll()
          .where("messageId", "=", queued.input.messageId)
          .executeTakeFirst(),
      ).toMatchObject({
        state: "cancelled",
        cancelReason: "task-done",
      });
      if (steered)
        expect(
          await database
            .selectFrom("threadInputs")
            .select(["state", "cancelReason"])
            .where("messageId", "=", steered.input.messageId)
            .executeTakeFirst(),
        ).toEqual({
          state: "cancelled",
          cancelReason: "task-done",
        });
      if (request)
        expect(
          await database
            .selectFrom("requests")
            .selectAll()
            .where("id", "=", request.id)
            .executeTakeFirst(),
        ).toMatchObject({
          status: "cancelled",
          cancellationReason: "thread-archived",
        });
      expect((await setDone(f, true, "done")).wasDuplicate).toBe(true);
      expect((await setDone(f, false, "reopen")).thread.doneAt).toBeNull();
      const next = await send(f, "after-reopen");
      expect(next.input.state).toBe("pending");
      if (status === "running") {
        await store.commitRunnerEvent({
          environmentId: f.environmentId,
          runnerBootId: f.runnerBootId,
          runnerId: f.runnerId,
          event: pendingEvent({
            bindingGeneration: f.bindingGeneration,
            data: {
              status: "interrupted",
            },
            environmentId: f.environmentId,
            ordinal: f.ordinal++,
            runId: run.id,
            threadId: f.thread.id,
            type: "run.interrupted",
          }),
        });
      }
      const followOn = await database
        .selectFrom("runs")
        .selectAll()
        .where("threadId", "=", f.thread.id)
        .where("status", "=", "queued")
        .executeTakeFirstOrThrow();
      const command = await database
        .selectFrom("commands")
        .select("id")
        .where("runId", "=", followOn.id)
        .where("type", "=", "run.execute")
        .executeTakeFirstOrThrow();
      await store.claimCommand(command.id, "reopen-dispatcher");
      await expect(bind(f, followOn.id)).resolves.toMatchObject({
        bindingGeneration: expect.any(Number),
      });
      matrix[status] = {
        threadId: f.thread.id,
        runId: run.id,
        changes: await taskChange(f.thread.id, done.asOfSequence),
        rows: await database
          .selectFrom("threadInputs")
          .selectAll()
          .where("threadId", "=", f.thread.id)
          .execute(),
      };
    },
  );
  it.each([false, true])(
    "applies self-Done at Run end unless a person queues work: %s",
    async (pending) => {
      const f = await fixture(`self-${pending}`);
      const run = await running(f, `self-${pending}`);
      const result = await store.setThreadDone({
        done: true,
        actorRunId: run.id,
        threadId: f.thread.id,
        requestedBy: f.userId,
        idempotencyKey: "self-done",
      });
      expect(result.doneWhenRunEnds).toBe(true);
      expect(result.thread.doneAt).toBeNull();
      if (pending) await send(f, "person-during-run");
      await finish(f, run.id);
      const thread = await store.getThreadForOwner(f.thread.id, f.userId);
      expect(thread?.doneAt === null).toBe(pending);
      expect(
        await database
          .selectFrom("runs")
          .select("doneWhenFinished")
          .where("id", "=", run.id)
          .executeTakeFirst(),
      ).toEqual({
        doneWhenFinished: false,
      });
      matrix[`self-${pending}`] = {
        runId: run.id,
        thread,
      };
    },
  );
  it("refuses an agent's self-Done while automations of its own task are active", async () => {
    const f = await fixture("self-done-active-automation");
    const triggers = new TriggerStore(database);
    const automation = (name: string) => daily(f, name);
    const morning = await automation("Morning check");
    const run = await running(f, "self-done-active-automation");
    const selfDone = (idempotencyKey: string) =>
      store.setThreadDone({
        done: true,
        actorRunId: run.id,
        threadId: f.thread.id,
        requestedBy: f.userId,
        idempotencyKey,
      });
    // Done would pause it and nothing would start it again, so the agent hears it instead.
    await expect(selfDone("self-done-refused")).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining('"Morning check"'),
    });
    expect(await statusOf(morning)).toBe("active");
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: f.userId,
      status: "paused",
      triggerId: morning,
    });
    expect((await selfDone("self-done-accepted")).doneWhenRunEnds).toBe(true);
    // One it set up after that keeps its task open too.
    const evening = await automation("Evening check");
    await finish(f, run.id);
    expect((await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt).toBeNull();
    expect(await statusOf(evening)).toBe("active");
    // The person's own Done still pauses what the task runs.
    await setDone(f, true, "person-done");
    expect(await statusOf(evening)).toBe("paused");
  });
  it("tells a task which of its automations Done paused, with the next turn it takes", async () => {
    const f = await fixture("paused-note");
    await finish(f, (await running(f, "paused-note")).id);
    const triggers = new TriggerStore(database);
    const morning = await daily(f, "Morning check");
    const held = await daily(f, "Held by hand");
    const control = (triggerId: TriggerId, status: "active" | "paused") =>
      triggers.setStatus({ actorThreadId: null, ownerId: f.userId, status, triggerId });
    await control(held, "paused");
    const seen = async () => ({
      ...(await database
        .selectFrom("threads")
        .select(["latestRunCompletedAt", "latestDirectMessageAt", "askedAt", "status"])
        .where("id", "=", f.thread.id)
        .executeTakeFirstOrThrow()),
      ...(await database
        .selectFrom("clientSyncState")
        .select("unreadTaskCount")
        .executeTakeFirstOrThrow()),
      runs: await database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", f.thread.id)
        .execute(),
      waiting: await database
        .selectFrom("threadWorkInputs")
        .select("messageId")
        .where("threadId", "=", f.thread.id)
        .where("state", "in", ["pending", "claimed"])
        .execute(),
    });
    const before = await seen();
    await setDone(f, true, "paused-note-done");
    await setDone(f, true, "paused-note-done");
    const [note, ...others] = await notes(f.thread.id);
    expect(others).toEqual([]);
    expect(note).toEqual({
      id: note!.id,
      author: { kind: "platform", cause: automationsPausedCause },
      state: "pending",
      text: automationsPausedText([{ id: morning, name: "Morning check" }]),
    });
    // It is the agent's to read: it starts nothing, and nobody is shown it or alerted.
    expect(await seen()).toEqual(before);
    expect((await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt).not.toBeNull();
    for (const view of [{}, { view: "chat" }] as const) {
      const page = await readTranscriptPage(database, {
        ...view,
        scope: { kind: "thread", threadId: f.thread.id },
        viewerId: f.userId,
      });
      expect(JSON.stringify(page)).not.toContain("Morning check");
    }

    // Opened, with one more automation, and Done again before any turn: one note, of both.
    await setDone(f, false, "paused-note-reopen");
    const evening = await daily(f, "Evening check");
    await setDone(f, true, "paused-note-again");
    const [first, second] = await notes(f.thread.id);
    expect(first).toMatchObject({ id: note!.id, state: "cancelled" });
    expect(second).toMatchObject({
      state: "pending",
      text: automationsPausedText([
        { id: morning, name: "Morning check" },
        { id: evening, name: "Evening check" },
      ]),
    });

    const run = await running(f, "paused-note-next");
    expect((await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt).toBeNull();
    const { reportContext } = await database
      .selectFrom("runs")
      .select("reportContext")
      .where("id", "=", run.id)
      .executeTakeFirstOrThrow();
    expect(reportContext?.messageIds).toEqual([second!.id]);
    await finish(f, run.id);

    // Nothing ran this time, so there is nothing to tell; what was read stays read.
    await setDone(f, true, "paused-note-nothing");
    expect(await notes(f.thread.id)).toHaveLength(2);
    await setDone(f, false, "paused-note-reopen-again");
    await control(morning, "active");
    await setDone(f, true, "paused-note-third");
    expect((await notes(f.thread.id)).map(({ state }) => state)).toEqual([
      "cancelled",
      "delivered",
      "pending",
    ]);
  });
  it("ends with a chat the automations in tasks of their own, which outlive an ordinary task", async () => {
    const f = await fixture("chat-own-tasks");
    const here = await daily(f, "Morning check");
    const apart = await daily(f, "Price watch", true);
    const { anchorThreadId: own } = await database
      .selectFrom("triggers")
      .select("anchorThreadId")
      .where("id", "=", apart)
      .executeTakeFirstOrThrow();
    const child = { ...f, thread: { ...f.thread, id: own } };
    await setDone(f, true, "ordinary");
    expect(await statusOf(here)).toBe("paused");
    expect(await statusOf(apart)).toBe("active");
    await setDone(f, false, "ordinary-reopen");

    await store.setThreadChat({
      threadId: f.thread.id,
      requestedBy: f.userId,
      chat: true,
      idempotencyKey: "chat",
    });
    const run = await running(f, "chat-own-tasks-self");
    await expect(
      store.setThreadDone({
        done: true,
        actorRunId: run.id,
        threadId: f.thread.id,
        requestedBy: f.userId,
        idempotencyKey: "chat-self-done",
      }),
    ).rejects.toThrow('This task still runs "Price watch".');
    await finish(f, run.id);

    const working = await running(child, "chat-own-tasks-child");
    const done = await setDone(f, true, "chat-done");
    expect(await statusOf(apart)).toBe("paused");
    expect(done.interruptCommands).toMatchObject([{ runId: working.id }]);
    // The chat is who resumes them, so it hears of them all, and the task they run in of none.
    expect((await notes(f.thread.id)).findLast(({ state }) => state === "pending")).toMatchObject({
      text: automationsPausedText([
        { id: here, name: "Morning check" },
        { id: apart, name: "Price watch" },
      ]),
    });
    expect(await notes(own)).toEqual([]);

    // Resumed, it works as before: its own task never became Done, which would refuse it.
    await setDone(f, false, "chat-reopen");
    const { status } = await new TriggerStore(database).setStatus({
      actorThreadId: null,
      ownerId: f.userId,
      status: "active",
      triggerId: apart,
    });
    expect(status).toBe("active");
    expect((await store.getThreadForOwner(own, f.userId))?.doneAt).toBeNull();
  });
  it("marks a task Done whose agent ended, and leaves it no note", async () => {
    const f = await fixture("paused-note-ended");
    const { connection } = await connected(f, "paused-note-ended");
    await database
      .updateTable("threads")
      .set({ originConnectionId: connection.id })
      .where("id", "=", f.thread.id)
      .execute();
    const check = await daily(f, "Morning check");
    await database
      .updateTable("agentConnections")
      .set({ revokedAt: new Date() })
      .where("id", "=", connection.id)
      .execute();
    expect((await setDone(f, true, "paused-note-ended")).thread.doneAt).not.toBeNull();
    expect(await statusOf(check)).toBe("paused");
    expect(await notes(f.thread.id)).toEqual([]);
  });
  it("reopen clears a pending self-Done intent", async () => {
    const f = await fixture("self-reopen");
    const run = await running(f, "self-reopen");
    await store.setThreadDone({
      done: true,
      actorRunId: run.id,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: "self-intent",
    });
    await setDone(f, false, "reopen-intent");
    await finish(f, run.id);
    expect((await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt).toBeNull();
  });
  it("keeps an agent's self-Done intent when it reopens another task", async () => {
    const f = await fixture("self-reopen-other");
    const { thread: other } = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
      idempotencyKey: "thread-self-reopen-other-second",
      modelSelection,
      title: "Another task",
    });
    await store.setThreadDone({
      done: true,
      threadId: other.id,
      requestedBy: f.userId,
      idempotencyKey: "other-done",
    });
    const run = await running(f, "self-reopen-other");
    await store.setThreadDone({
      done: true,
      actorRunId: run.id,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: "self-intent-before-reopen",
    });
    await store.setThreadDone({
      done: false,
      actorRunId: run.id,
      threadId: other.id,
      requestedBy: f.userId,
      idempotencyKey: "reopen-other",
    });
    await finish(f, run.id);
    expect((await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt).not.toBeNull();
    expect((await store.getThreadForOwner(other.id, f.userId))?.doneAt).toBeNull();
  });

  it("lets a Main worker write its assigner, stop its subtree and pause its Trigger", async () => {
    const f = await fixture("cascade");
    const parentRun = await running(f, "cascade");
    const child = await delegate(f, parentRun.id, "cascade-child");
    await database
      .updateTable("runs")
      .set({
        status: "running",
      })
      .where("id", "=", child.run.id)
      .execute();
    await store.renameThread({
      actorRunId: child.run.id,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: "child-renames-parent",
      title: "Renamed by a Main worker",
    });
    expect((await store.getThreadForOwner(f.thread.id, f.userId))?.title).toBe(
      "Renamed by a Main worker",
    );
    const triggers = new TriggerStore(database);
    const trigger = await triggers.create({
      actorThreadId: null,
      anchorThreadId: child.thread.id,
      createdBy: f.userId,
      idempotencyKey: "child-trigger",
      name: "Child schedule",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: {
          kind: "at",
          at: new Date(Date.now() + 60_000).toISOString(),
          payload: null,
        },
      },
    });
    const own = await daily(f, "Parent schedule");
    const done = await store.setThreadDone({
      done: true,
      actorRunId: child.run.id,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: "child-stops-parent-subtree",
    });
    // Each task hears of its own automations, and only of those.
    expect(await notes(f.thread.id)).toMatchObject([
      { text: automationsPausedText([{ id: own, name: "Parent schedule" }]) },
    ]);
    expect(await notes(child.thread.id)).toMatchObject([
      { text: automationsPausedText([{ id: trigger.trigger.id, name: "Child schedule" }]) },
    ]);
    expect(await store.getThreadForOwner(f.thread.id, f.userId)).toMatchObject({
      doneAt: expect.any(String),
      doneBy: "agent",
    });
    expect(await store.getThreadForOwner(child.thread.id, f.userId)).toMatchObject({
      doneAt: expect.any(String),
      doneBy: "agent",
    });
    expect(
      await database
        .selectFrom("delegations")
        .select("status")
        .where("id", "=", child.assignment.id)
        .executeTakeFirst(),
    ).toEqual({
      status: "cancelled",
    });
    expect(
      await database
        .selectFrom("triggers")
        .select(["status", "nextFireAt", "pauseReason", "pausedBy"])
        .where("id", "=", trigger.trigger.id)
        .executeTakeFirst(),
    ).toEqual({
      status: "paused",
      nextFireAt: null,
      pauseReason: "Paused because its task was marked done.",
      pausedBy: "system",
    });
    expect(done.interruptCommands.map(({ runId }) => runId).sort()).toEqual(
      [parentRun.id, child.run.id].sort(),
    );
    matrix.cascade = {
      changes: await taskChange(f.thread.id, done.asOfSequence),
      childThreadId: child.thread.id,
      assignmentId: child.assignment.id,
      triggerId: trigger.trigger.id,
    };
  });
  it("preserves the person's Done timestamp and attribution when a deferred self-Done Run finalizes later", async () => {
    const f = await fixture("self-done-vs-person-done");
    const run = await running(f, "self-done-race");

    // The active Run schedules deferred self-Done for when it finishes.
    const selfDone = await store.setThreadDone({
      done: true,
      actorRunId: run.id,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: "run-self-done",
    });
    expect(selfDone.doneWhenRunEnds).toBe(true);
    expect((await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt).toBeNull();

    // Before the Run exits, the person marks the task Done directly.
    const personDone = await store.setThreadDone({
      done: true,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: "person-done-first",
    });
    expect(personDone.doneWhenRunEnds).toBe(false);
    const personDoneAt = personDone.thread.doneAt;
    expect(personDoneAt).not.toBeNull();
    expect(personDone.thread.doneBy).toBe("person");

    // When the interrupted Run finalizes later, finalization must NOT overwrite person Done.
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: { status: "interrupted" },
        environmentId: f.environmentId,
        ordinal: f.ordinal++,
        runId: run.id,
        threadId: f.thread.id,
        type: "run.interrupted",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });

    const after = await store.getThreadForOwner(f.thread.id, f.userId);
    expect(after?.doneBy).toBe("person");
    expect(after?.doneAt).toBe(personDoneAt);
  });
  it("keeps an own-task automation running past its Done parent, which its reports and notices reopen", async () => {
    const f = await fixture("own-task");
    const triggers = new TriggerStore(database);
    const monitor = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.thread.id,
      createdBy: f.userId,
      idempotencyKey: "own-task-monitor",
      name: "Deal monitor",
      ownTask: true,
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "*/30 * * * *", timezone: "UTC" },
      },
    });
    const ownTask = monitor.trigger.anchorThreadId;
    const runIn = async (threadId: typeof ownTask, key: string) => {
      const sent = await store.enqueueThreadInput({
        content: [{ type: "text", text: key }],
        idempotencyKey: key,
        policy: "queue",
        requestedBy: f.userId,
        source: { kind: "human" },
        threadId,
      });
      await database
        .updateTable("runs")
        .set({ status: "running" })
        .where("id", "=", sent.run!.id)
        .execute();
      return sent.run!.id;
    };
    const { thread: unrelated } = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
      idempotencyKey: "own-task-unrelated",
      modelSelection,
      title: "Unrelated",
    });
    const [monitorRun, unrelatedRun] = [
      await runIn(ownTask, "own-task-check"),
      await runIn(unrelated.id, "own-task-unrelated-work"),
    ];
    const isDone = async () =>
      (await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt != null;
    await setDone(f, true, "own-task-done");
    expect(
      await database
        .selectFrom("triggers")
        .select("status")
        .where("id", "=", monitor.trigger.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "active" });

    // A stopped automation is reported where its owner finds it: the Done parent.
    await commitPersonalMutation(database, (transaction) =>
      recordAutomationFailure(transaction, {
        detail: "Site changed",
        reason: "paused",
        triggerId: monitor.trigger.id,
      }),
    );
    const [notice] = await new AutomationFailureStore(database).listDue();
    expect(notice).toMatchObject({
      anchorThreadId: ownTask,
      anchorThreadTitle: "Deal monitor",
      destinationThreadId: f.thread.id,
    });
    const deliverNotice = (threadId: typeof ownTask) =>
      store.enqueueThreadInput({
        content: [{ type: "text", text: "The automation stopped." }],
        idempotencyKey: `automation-failure:${notice!.id}:${threadId}`,
        policy: "queue",
        requestedBy: f.userId,
        source: { kind: "automation", noticeId: notice!.id, triggerId: monitor.trigger.id },
        threadId,
      });
    await expect(deliverNotice(unrelated.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(deliverNotice(ownTask)).rejects.toMatchObject({ code: "forbidden" });
    await deliverNotice(f.thread.id);
    expect(await isDone()).toBe(false);

    // Queued work reopens it only from a task linked under it.
    await setDone(f, true, "own-task-done-again");
    const report = (sourceRunId: typeof monitorRun, key: string) =>
      store.enqueueThreadInput({
        content: [{ type: "text", text: "Found a deal" }],
        idempotencyKey: key,
        policy: "queue",
        requestedBy: f.userId,
        source: { kind: "agent", runId: sourceRunId },
        threadId: f.thread.id,
      });
    await expect(report(unrelatedRun, "own-task-unrelated-report")).rejects.toMatchObject({
      code: "conflict",
      message: "This task is Done. Reopen it first.",
    });
    expect(await isDone()).toBe(true);
    expect((await report(monitorRun, "own-task-report")).input.state).toBe("pending");
    expect(await isDone()).toBe(false);
  });
  it("lets queued work reopen a Done delegator from a task inside it, not from one at the top", async () => {
    const f = await fixture("placed-report");
    const parentRun = await running(f, "placed-report");
    const inside = await delegate(f, parentRun.id, "placed-report-inside");
    const top = await delegate(f, parentRun.id, "placed-report-top", true);
    expect(inside.thread.parentThreadId).toBe(f.thread.id);
    expect(top.thread.parentThreadId).toBeNull();
    await finish(f, parentRun.id);
    // Done ends both delegations; only placement still relates the tasks.
    await setDone(f, true, "placed-report-done");
    expect(
      await database
        .selectFrom("delegations")
        .select("status")
        .where("parentThreadId", "=", f.thread.id)
        .where("status", "=", "open")
        .execute(),
    ).toEqual([]);
    // Work may queue to a task only at no lower an access mode than that task's.
    await database
      .updateTable("threads")
      .set({ accessMode: f.thread.accessMode })
      .where("id", "in", [inside.thread.id, top.thread.id])
      .execute();
    // Later work in each task, as the person asks for it there.
    const later = async (threadId: typeof f.thread.id, key: string) => {
      const sent = await store.enqueueThreadInput({
        content: [{ type: "text", text: key }],
        idempotencyKey: key,
        policy: "queue",
        requestedBy: f.userId,
        source: { kind: "human" },
        threadId,
      });
      await database
        .updateTable("runs")
        .set({ status: "running" })
        .where("id", "=", sent.run!.id)
        .execute();
      return sent.run!.id;
    };
    const insideRun = await later(inside.thread.id, "placed-report-inside-work");
    const topRun = await later(top.thread.id, "placed-report-top-work");
    const report = (runId: RunId, key: string) =>
      store.enqueueThreadInput({
        content: [{ type: "text", text: "Found a deal" }],
        idempotencyKey: key,
        policy: "queue",
        requestedBy: f.userId,
        source: { kind: "agent", runId },
        threadId: f.thread.id,
      });
    await expect(report(topRun, "placed-report-top-queue")).rejects.toMatchObject({
      code: "conflict",
      message: "This task is Done. Reopen it first.",
    });
    expect((await report(insideRun, "placed-report-inside-queue")).input.state).toBe("pending");
    expect((await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt).toBeNull();
  });
  it("delivers a completed child's return to a Done parent as a report", async () => {
    const f = await fixture("return");
    const parentRun = await running(f, "return");
    const child = await delegate(f, parentRun.id, "return-child");
    const childFixture = {
      ...f,
      thread: child.thread,
    };
    await store.claimCommand(child.command.id, "child-dispatcher");
    const binding = await bind(childFixture, child.run.id);
    childFixture.bindingGeneration = binding.bindingGeneration;
    childFixture.ordinal = 0;
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data: {
          status: "running",
        },
        environmentId: f.environmentId,
        ordinal: childFixture.ordinal++,
        runId: child.run.id,
        threadId: child.thread.id,
        type: "run.started",
      }),
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data: {
          content: [
            {
              type: "text",
              text: "Checked.",
            },
          ],
          messageId: createId("message"),
        },
        environmentId: f.environmentId,
        ordinal: childFixture.ordinal++,
        runId: child.run.id,
        threadId: child.thread.id,
        type: "assistant.message",
      }),
    });
    await finish(childFixture, child.run.id);
    await setDone(f, true, "parent-done");
    await store.drainPendingAssignmentReturns();
    const assignment = await database
      .selectFrom("delegations")
      .selectAll()
      .where("id", "=", child.assignment.id)
      .executeTakeFirstOrThrow();
    expect(assignment.resultStatus).toBe("delivered");
    const reports = await database
      .selectFrom("threadInputs")
      .selectAll()
      .where("threadId", "=", f.thread.id)
      .where("policy", "=", "report")
      .execute();
    expect(reports).toHaveLength(1);
    matrix.return = {
      assignment,
      reports,
    };
  });
  function delegate(f: Fixture, parentRunId: RunId, key: string, topLevel?: true) {
    return store.delegateThread({
      ...(topLevel ? { topLevel } : {}),
      accessMode: "auto",
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
      idempotencyKey: key,
      modelSelection,
      origin: {
        kind: "run",
        parentRunId,
        parentThreadId: f.thread.id,
      },
      task: [
        {
          type: "text",
          text: key,
        },
      ],
      title: key,
    });
  }
  async function finish(f: Fixture, runId: RunId) {
    return store.commitRunnerEvent({
      environmentId: f.environmentId,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: {
          status: "completed",
        },
        environmentId: f.environmentId,
        ordinal: f.ordinal++,
        runId,
        threadId: f.thread.id,
        type: "run.completed",
      }),
    });
  }
  it("keeps Done private to the personal owner and preserves unread content", async () => {
    const f = await fixture("members");
    const member = await store.createUser("Reader");

    await expect(
      store.setThreadDone({
        done: true,
        threadId: f.thread.id,
        requestedBy: member,
        idempotencyKey: "member-refused",
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    const done = await setDone(f, true, "creator-done");
    await expect(store.getThreadForOwner(f.thread.id, member)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await taskChange(f.thread.id, done.asOfSequence)).toMatchObject([
      { payload: { doneAt: done.thread.doneAt } },
    ]);
    matrix.members = {
      threadId: f.thread.id,
      member,
      doneAt: done.thread.doneAt,
    };
  });
  it("settles a delegated agent's Assignment before applying its self-Done", async () => {
    const f = await fixture("delegated-self");
    const parent = await running(f, "delegated-self");
    const child = await delegate(f, parent.id, "delegated-self-child");
    const worker = {
      ...f,
      thread: child.thread,
    };
    await activateChild(worker, child);
    const intent = await store.setThreadDone({
      done: true,
      actorRunId: child.run.id,
      threadId: child.thread.id,
      requestedBy: f.userId,
      idempotencyKey: "worker-intent",
    });
    expect(intent.doneWhenRunEnds).toBe(true);
    await finish(worker, child.run.id);
    expect(
      (
        await database
          .selectFrom("delegations")
          .select("status")
          .where("id", "=", child.assignment.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("completed");
    expect((await store.getThreadForOwner(child.thread.id, f.userId))?.doneAt).not.toBeNull();
  });
  it("keeps parent and child Done when the child completes while Done holds its Run fence", async () => {
    const f = await fixture("completion-race");
    const parent = await running(f, "completion-race");
    const child = await delegate(f, parent.id, "completion-race-child");
    const worker = {
      ...f,
      thread: child.thread,
    };
    await activateChild(worker, child);
    const barrier = pauseAfterLock(
      database,
      (node) => node.includes('"name":"runs"') && node.includes("ForNoKeyUpdate"),
    );
    const peer = new OpensteerStore(barrier.database);
    const done = peer.setThreadDone({
      done: true,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: "racing-done",
    });
    let completion: ReturnType<typeof finish> | undefined;
    try {
      await barrier.reached;
      completion = finish(worker, child.run.id);
      barrier.release();
      await done;
      await completion;
      expect((await store.getThreadForOwner(child.thread.id, f.userId))?.doneAt).not.toBeNull();
      expect((await store.getThreadForOwner(f.thread.id, f.userId))?.doneAt).not.toBeNull();
      expect(
        (
          await database
            .selectFrom("delegations")
            .select("status")
            .where("id", "=", child.assignment.id)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe("cancelled");
      expect(barrier.conflicts).toEqual([]);
      matrix.completionRace = {
        parent: f.thread.id,
        child: child.thread.id,
        assignmentId: child.assignment.id,
      };
    } finally {
      barrier.release();
      await Promise.allSettled([done, ...(completion ? [completion] : [])]);
    }
  });
  async function activateChild(f: Fixture, child: Awaited<ReturnType<typeof delegate>>) {
    await store.claimCommand(child.command.id, "child-dispatcher");
    const binding = await bind(f, child.run.id);
    f.bindingGeneration = binding.bindingGeneration;
    f.ordinal = 0;
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data: {
          status: "running",
        },
        environmentId: f.environmentId,
        ordinal: f.ordinal++,
        runId: child.run.id,
        threadId: f.thread.id,
        type: "run.started",
      }),
    });
  }
  it("moves a quiet task to Done for its creator, and only while it stays quiet", async () => {
    const f = await fixture("quiet");
    const quiet = () =>
      store.listQuietTasks({
        now,
        limit: 100,
      });
    await touched(f, 2);
    expect(await quiet()).toEqual([]);
    await touched(f, 4);
    expect(await quiet()).toEqual([
      expect.objectContaining({
        threadId: f.thread.id,
        createdBy: f.userId,
      }),
    ]);
    // Reading it is touching it.
    await database
      .insertInto("threadVisits")
      .values({
        threadId: f.thread.id,
        userId: f.userId,
        lastVisitedAt: new Date(),
        updatedAt: new Date(),
      })
      .execute();
    expect(await quiet()).toEqual([]);
    await database
      .updateTable("threadVisits")
      .set({
        updatedAt: daysAgo(4),
      })
      .where("threadId", "=", f.thread.id)
      .execute();
    await database
      .updateTable("personalSettings")
      .set({
        quietTaskDays: 0,
      })
      .where("ownerId", "=", f.userId)
      .execute();
    expect(await quiet()).toEqual([]);
    await database
      .updateTable("personalSettings")
      .set({
        quietTaskDays: 3,
      })
      .where("ownerId", "=", f.userId)
      .execute();
    const trigger = await new TriggerStore(database).create({
      actorThreadId: null,
      anchorThreadId: f.thread.id,
      createdBy: f.userId,
      idempotencyKey: "quiet-trigger",
      name: "Quiet schedule",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: {
          kind: "at",
          at: new Date(Date.now() + 60_000).toISOString(),
          payload: null,
        },
      },
    });
    await touched(f, 4);
    expect(await quiet()).toEqual([]);
    await database
      .updateTable("triggers")
      .set({
        status: "paused",
      })
      .where("id", "=", trigger.trigger.id)
      .execute();
    expect(await quiet()).toEqual([]);
    await database
      .updateTable("triggers")
      .set({
        status: "archived",
        nextFireAt: null,
      })
      .where("id", "=", trigger.trigger.id)
      .execute();
    expect(await quiet()).toEqual([
      expect.objectContaining({
        threadId: f.thread.id,
      }),
    ]);
    const [candidate] = await quiet();

    // Touched between the scan and its turn: nothing changes and nothing is recorded.
    await touched(f, 0);
    const beforeQuiet = (
      await database.selectFrom("clientSyncState").select("sequence").executeTakeFirstOrThrow()
    ).sequence;
    const skipped = await moveQuietly(f, candidate!.updatedAt);
    expect(skipped.thread).toMatchObject({
      doneAt: null,
      doneReason: null,
    });
    expect(skipped.asOfSequence).toBe(beforeQuiet);
    expect(await quietCommands(f)).toEqual([]);
    await touched(f, 4);
    const moved = await moveQuietly(f, candidate!.updatedAt);
    expect(moved.thread).toMatchObject({
      doneReason: "quiet",
      doneAt: expect.any(String),
    });
    expect(await taskChange(f.thread.id, moved.asOfSequence)).toMatchObject([
      { payload: { doneAt: moved.thread.doneAt } },
    ]);
    expect(await quietCommands(f)).toEqual([
      {
        authoritySource: {
          kind: "quiet-tasks",
          userId: f.userId,
        },
      },
    ]);
    // Reopening forgets why, and restarts the quiet clock.
    const reopened = await setDone(f, false, "quiet-reopen");
    expect(reopened.thread).toMatchObject({
      doneAt: null,
      doneReason: null,
    });
    expect(await quiet()).toEqual([]);
  });
  it("lets a task a Stop left holding nothing go quiet like any other", async () => {
    const f = await fixture("quiet-stopped");
    const quiet = async () =>
      (await store.listQuietTasks({ now, limit: 100 })).filter(
        ({ threadId }) => threadId === f.thread.id,
      );
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true, inputQueuePausedBy: f.userId })
      .where("id", "=", f.thread.id)
      .execute();
    await touched(f, 4);
    expect(await quiet()).toEqual([expect.objectContaining({ threadId: f.thread.id })]);
    const moved = await moveQuietly(f, (await quiet())[0]!.updatedAt);
    expect(moved.thread).toMatchObject({ doneReason: "quiet", inputQueuePaused: false });
  });
  it("leaves a task whose last message's delivery is unknown where it is", async () => {
    const f = await fixture("quiet-unknown");
    await running(f, "quiet-unknown");
    const sent = await store.enqueueThreadInput({
      content: [
        {
          type: "text",
          text: "A steer the Run may not have seen",
        },
      ],
      idempotencyKey: "quiet-unknown-steer",
      policy: "steer",
      requestedBy: f.userId,
      source: {
        kind: "human",
      },
      threadId: f.thread.id,
    });
    await database
      .updateTable("runs")
      .set({
        status: "interrupted",
        completedAt: new Date(),
      })
      .where("threadId", "=", f.thread.id)
      .execute();
    const completed = await database
      .selectFrom("runs")
      .select("completedAt")
      .where("threadId", "=", f.thread.id)
      .executeTakeFirstOrThrow();
    await store.notificationState.visit({
      threadId: f.thread.id,
      userId: f.userId,
      visitedAt: completed.completedAt!.toISOString(),
    });
    await database
      .updateTable("threadVisits")
      .set({ updatedAt: daysAgo(4) })
      .where("threadId", "=", f.thread.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({
        state: "unknown",
      })
      .where("messageId", "=", sent.input.messageId)
      .execute();
    await touched(f, 4);
    const quiet = () =>
      store.listQuietTasks({
        now: new Date(),
        limit: 100,
      });
    expect(await quiet()).toEqual([]);
    await database
      .updateTable("threadInputs")
      .set({
        state: "delivered",
        deliveredAt: new Date(),
      })
      .where("messageId", "=", sent.input.messageId)
      .execute();
    expect(await quiet()).toEqual([
      expect.objectContaining({
        threadId: f.thread.id,
      }),
    ]);
  });
  it("reopens a Done task its writer may reopen, and refuses another member's message", async () => {
    const f = await fixture("write-reopens");
    await setDone(f, true, "write-reopens-done");
    const sent = await send(f, "write-reopens-message");
    expect(sent.input.state).toBe("pending");
    expect(await store.getThreadForOwner(f.thread.id, f.userId)).toMatchObject({
      doneAt: null,
      doneReason: null,
    });
    const { thread: theirs } = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
      idempotencyKey: "thread-write-reopens-theirs",
      modelSelection,
      title: "Not the member's",
    });
    await setDone(
      {
        ...f,
        thread: theirs,
      },
      true,
      "write-reopens-theirs-done",
    );
    const member = await store.createUser("Member");

    await expect(
      store.enqueueThreadInput({
        content: [
          {
            type: "text",
            text: "From a member",
          },
        ],
        idempotencyKey: "member-message",
        policy: "queue",
        requestedBy: member,
        source: {
          kind: "human",
        },
        threadId: theirs.id,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });
  it("lists Done tasks newest Done first, apart from when they were asked", async () => {
    const f = await fixture("done-order");
    const { thread: later } = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harness.id,
      idempotencyKey: "thread-done-order-later",
      modelSelection,
      title: "Asked later",
    });
    await setDone(
      {
        ...f,
        thread: later,
      },
      true,
      "done-order-later",
    );
    await setDone(f, true, "done-order-first");
    const page = await store.taskPageForUser({
      window: "done",
      limit: 1,
      viewerId: f.userId,
    });
    expect(page.tasks.map(({ id }) => id)).toEqual([f.thread.id]);
    expect(page.hasMore).toBe(true);
    const next = await store.taskPageForUser({
      before: page.nextBefore!,
      window: "done",
      limit: 1,
      viewerId: f.userId,
    });
    expect(next.tasks.map(({ id }) => id)).toEqual([later.id]);
  });
  async function touched(f: Fixture, days: number) {
    await database
      .updateTable("threads")
      .set({
        updatedAt: daysAgo(days),
        status: "idle",
      })
      .where("id", "=", f.thread.id)
      .execute();
  }
  function moveQuietly(f: Fixture, updatedAt: Date) {
    return store.setThreadDone({
      done: true,
      quiet: true,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: `quiet-done:${f.thread.id}:${updatedAt.toISOString()}`,
    });
  }
  async function quietCommands(f: Fixture) {
    return database
      .selectFrom("commands")
      .select("authoritySource")
      .where("threadId", "=", f.thread.id)
      .where("idempotencyKey", "like", "quiet-done:%")
      .execute();
  }

  function send(f: Fixture, key: string) {
    return store.enqueueThreadInput({
      content: [
        {
          type: "text",
          text: key,
        },
      ],
      idempotencyKey: key,
      policy: "queue",
      requestedBy: f.userId,
      source: {
        kind: "human",
      },
      threadId: f.thread.id,
    });
  }
  /** A task's daily automation, in the task or (`ownTask`) in one of its own under it. */
  async function daily(f: Pick<Fixture, "thread" | "userId">, name: string, ownTask = false) {
    const { trigger } = await new TriggerStore(database).create({
      actorThreadId: null,
      anchorThreadId: f.thread.id,
      createdBy: f.userId,
      idempotencyKey: name,
      name,
      ...(ownTask ? { ownTask } : {}),
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 7 * * *", timezone: "UTC" },
      },
    });
    return trigger.id;
  }
  async function statusOf(id: TriggerId) {
    const { status } = await database
      .selectFrom("triggers")
      .select("status")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return status;
  }
  /** The notes a task was left, oldest first. */
  async function notes(threadId: ThreadId) {
    const rows = await database
      .selectFrom("messages")
      .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
      .select(["messages.id", "messages.author", "messages.content", "threadInputs.state"])
      .where("messages.threadId", "=", threadId)
      .where("threadInputs.policy", "=", "report")
      .orderBy("messages.sequence")
      .execute();
    return rows.map(({ content, ...row }) => ({
      ...row,
      text: TextMessageContentSchema.parse(content)[0]!.text,
    }));
  }
  function setDone(f: Fixture, done: boolean, key: string) {
    return store.setThreadDone({
      done,
      threadId: f.thread.id,
      requestedBy: f.userId,
      idempotencyKey: key,
    });
  }
  async function claim(f: Fixture, suffix: string) {
    const sent = await store.enqueueThreadInput({
      content: [
        {
          text: `Work ${suffix}`,
          type: "text",
        },
      ],
      idempotencyKey: `send-${suffix}`,
      policy: "queue",
      requestedBy: f.userId,
      source: {
        kind: "human",
      },
      threadId: f.thread.id,
    });
    if (!sent.command || !sent.run) throw new Error("Expected a queued Run");
    await store.claimCommand(sent.command.id, `${suffix}-dispatcher`);
    return sent.run;
  }
  async function bind(
    f: Fixture,
    runId: Parameters<OpensteerStore["acquireExecutionBinding"]>[0]["runId"],
  ) {
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity,
      harnessInstanceId: f.harness.id,
      leaseTokenHash: `lease-${runId}`,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId,
      threadId: f.thread.id,
    });
    await store.bindProviderSession({
      bindingGeneration: binding.bindingGeneration,
      harnessInstanceId: f.harness.id,
      providerSessionId: binding.providerSessionId,
      providerSessionReference: `session-${f.thread.id}`,
      runId,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      threadId: f.thread.id,
    });
    return binding;
  }
  async function running(f: Fixture, suffix: string) {
    const run = await claim(f, suffix);
    const binding = await bind(f, run.id);
    f.bindingGeneration = binding.bindingGeneration;
    f.ordinal = 0;
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data: {
          status: "running",
        },
        environmentId: f.environmentId,
        ordinal: f.ordinal++,
        runId: run.id,
        threadId: f.thread.id,
        type: "run.started",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    return run;
  }
  async function openRequest(
    f: Fixture,
    run: {
      readonly id: RunId;
    },
    index: number,
  ) {
    const request = PendingRequestSchema.parse({
      callId: `call-${index}`,
      cancellationReason: null,
      createdAt: new Date().toISOString(),
      id: createId("request"),
      kind: "harness.approval",
      mode: "live",
      originatingOccurrenceId: null,
      originatingRunId: run.id,
      originatingThreadId: f.thread.id,
      payload: {
        kind: "harness.approval",
      },
      presentation: {
        detail: "Confirm",
        kind: "choice",
        options: [
          {
            hint: "confirm",
            id: "yes",
            label: "Yes",
          },
        ],
        title: "Continue?",
      },
      requestedBy: f.userId,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    });
    await store.commitRunnerEvent({
      environmentId: f.environmentId,
      event: pendingEvent({
        bindingGeneration: f.bindingGeneration,
        data: {
          request,
        },
        environmentId: f.environmentId,
        ordinal: f.ordinal++,
        runId: run.id,
        threadId: f.thread.id,
        type: "request.opened",
      }),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    return request;
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function fixture(suffix: string) {
    const f = await context.createRunFixture(suffix);
    await database.updateTable("personalSettings").set({ quietTaskDays: 3 }).execute();
    const descriptor = testRunnerDescriptor({
      environmentId: f.environmentId,
      runnerId: f.runnerId,
      name: "Fixture",
      runnerKind: "main",
    });
    await database
      .updateTable("runners")
      .set({
        capabilities: jsonValue(descriptor.capabilities),
        moduleDescriptors: descriptor.modules,
      })
      .where("id", "=", f.runnerId)
      .execute();
    return {
      bindingGeneration: 0,
      environmentId: f.environmentId,
      harness: f.harnessInstance,
      ordinal: 0,
      runnerBootId: `boot-${suffix}`,
      runnerId: f.runnerId,
      thread: f.thread,
      userId: f.userId,
    };
  }
});
function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1_000);
}
function pendingEvent<T extends PendingAgentEvent>(input: Omit<T, "emittedAt">): T {
  return {
    ...input,
    emittedAt: new Date().toISOString(),
  } as T;
}
