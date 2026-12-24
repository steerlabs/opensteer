import { everythingAgentGrant } from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { runContextLineage, threadContextLineage } from "./run-personal-context.js";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import { sql } from "kysely";
import { TriggerStore } from "./trigger-store.js";
import {
  describeStore,
  pendingEvent,
  testModelSelection,
  type StoreFixture,
} from "./store.integration.test-support.js";

/**
 * Whose a task is, as the Runner is told it: the person's own lineage only
 * while nobody but the person has written into the task or the tasks it
 * descends from. It narrows and never widens back.
 */
async function connectedAgent(f: StoreFixture, ownerId: string) {
  const connections = new AgentConnectionStore(f.database);
  const connection = await connections.create({
    accessMode: "full-access",
    grant: everythingAgentGrant,
    clientName: "Agent",
    expiresAt: new Date(Date.now() + 60_000),
    label: "Agent",
    resource: "https://test-host.invalid",
    userId: ownerId as never,
  });
  await connections.connect(connection.id, { accessHash: randomUUID() });
  return connection;
}

async function finish(
  f: StoreFixture,
  fixture: Awaited<ReturnType<StoreFixture["createRunFixture"]>>,
  run: { readonly id: string; readonly threadId: string },
) {
  const started = await startPersonalQueuedRunFixture(f.store, run.id as never);
  await f.store.commitRunnerEvent({
    environmentId: fixture.environmentId,
    runnerId: fixture.runnerId,
    runnerBootId: started.runnerBootId,
    event: pendingEvent({
      type: "run.completed",
      environmentId: fixture.environmentId,
      threadId: run.threadId as never,
      runId: run.id as never,
      bindingGeneration: started.bindingGeneration,
      ordinal: 1,
      data: { status: "completed" },
    }),
  });
}

describeStore("the person's own lineage", (it) => {
  it("counts Opensteer's own memory pass as the person's own automation", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("lineage-memory");
    const triggers = new TriggerStore(f.database);
    const job = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "memory-job",
      name: "Memory light pass",
      script: {
        interpreter: null,
        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { expression: "0 3 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    expect(
      (await threadContextLineage(f.database, fixture.threadId, fixture.userId)).personLineage,
    ).toBe(true);
    // A memory pass is driven by Opensteer's own fixed script for the person,
    // like any automation of theirs; its system role does not strip their configuration.
    await sql`update triggers set system_role = 'memory-light' where id = ${job.trigger.id}`.execute(
      f.database,
    );
    expect(
      (await threadContextLineage(f.database, fixture.threadId, fixture.userId)).personLineage,
    ).toBe(true);
  });

  it("stays the person's while only the person writes into it", async ({ storeFixture: f }) => {
    const fixture = await f.createRunFixture("lineage-own");
    const first = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "First" }],
      idempotencyKey: "own-first",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    expect((await runContextLineage(f.database, first.run.id)).personLineage).toBe(true);
    await startPersonalQueuedRunFixture(f.store, first.run.id);
    expect((await f.store.loadRunDispatchContext(first.command.id)).lineage.personLineage).toBe(
      true,
    );
  });

  it("is never the person's own again once a connected agent has written into it", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("lineage-connection");
    const agent = await connectedAgent(f, fixture.userId);
    const own = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Start" }],
      idempotencyKey: "connection-start",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    await finish(f, fixture, own.run);
    // A connected agent with `everything` sends into the person's task.
    const sent = await f.store.enqueueThreadInput({
      content: [{ type: "text", text: "From the agent" }],
      idempotencyKey: "connection-sends",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { connectionId: agent.id, kind: "connection" },
      threadId: fixture.threadId,
    });
    if (!sent.run) throw new Error("Expected the connected agent's Run");
    expect((await runContextLineage(f.database, sent.run.id)).personLineage).toBe(false);
    await finish(f, fixture, sent.run);
    // The person writes again: the task is still not the person's own.
    const again = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "The person again" }],
      idempotencyKey: "connection-again",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    expect((await runContextLineage(f.database, again.run.id)).personLineage).toBe(false);
    await startPersonalQueuedRunFixture(f.store, again.run.id);
    const context = await f.store.loadRunDispatchContext(again.command.id);
    expect(context.personalContext).toBe(true);
    expect(context.lineage.personLineage).toBe(false);
    // A task under it keeps that.
    const linkedUnder = async (parentThreadId: typeof fixture.threadId, key: string) =>
      (
        await f.store.createThread({
          createdBy: fixture.userId,
          environmentId: fixture.environmentId,
          harnessInstanceId: fixture.harnessInstance.id,
          idempotencyKey: key,
          modelSelection: testModelSelection,
          parentThreadId,
          title: key,
        })
      ).thread.id;
    const sub = await linkedUnder(fixture.threadId, "connection-sub");
    expect((await threadContextLineage(f.database, sub, fixture.userId)).personLineage).toBe(false);
    // The person's own automation anchored on it fires into a new task: still not own.
    const fired = async (anchorThreadId: typeof fixture.threadId, key: string) => {
      const triggers = new TriggerStore(f.database);
      const trigger = await triggers.create({
        actorThreadId: null,
        anchorThreadId,
        createdBy: fixture.userId,
        idempotencyKey: key,
        name: key,
        script: {
          interpreter: null,
          text: "console.log('ok')",
        },
        source: {
          kind: "schedule",
          schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
        },
      });
      const occurrence = await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: trigger.trigger.id,
      });
      const { thread } = await f.store.createThread({
        createdBy: fixture.userId,
        environmentId: fixture.environmentId,
        harnessInstanceId: fixture.harnessInstance.id,
        idempotencyKey: `${key}-work`,
        modelSelection: testModelSelection,
        title: `${key} work`,
      });
      await f.enqueueHumanTrigger({
        content: [{ type: "text", text: "Fired" }],
        idempotencyKey: `${key}-work`,
        requestedBy: fixture.userId,
        threadId: thread.id,
      });
      await sql`update thread_inputs set authority_source = ${JSON.stringify({ kind: "trigger-occurrence", occurrenceId: occurrence.id, userId: fixture.userId })}::jsonb where thread_id = ${thread.id}`.execute(
        f.database,
      );
      return (await threadContextLineage(f.database, thread.id, fixture.userId)).personLineage;
    };
    expect(await fired(fixture.threadId, "fires-into-written")).toBe(false);
    // The same automation on a task nobody else wrote to stays the person's own.
    const untouched = await f.createRunFixture("lineage-untouched");
    expect(await fired(untouched.threadId, "fires-into-own")).toBe(true);
    expect(
      (await threadContextLineage(f.database, untouched.threadId, fixture.userId)).personLineage,
    ).toBe(true);
  });

  it("indexes connection-written inputs so the lineage walk never scans thread_inputs", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("lineage-index");
    const plan = await f.database.transaction().execute(async (tx) => {
      await sql`set local enable_seqscan = off`.execute(tx);
      const result = await sql<{ "QUERY PLAN": unknown }>`
        explain (format json)
        select exists (
          select 1 from thread_inputs written
          where written.thread_id = ${fixture.threadId}
            and (
              written.state <> 'cancelled'
              or written.run_id is not null
              or written.steer_command_id is not null
              or written.delivered_at is not null
            )
            and written.connection_id is not null
        )
      `.execute(tx);
      return JSON.stringify(result.rows[0]?.["QUERY PLAN"] ?? null);
    });
    expect(plan).toContain("thread_inputs_written_by_connection");
  });

  it("reuses the active provider session when a connected agent with personal context writes into a task", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("lineage-session-reuse");
    const agent = await connectedAgent(f, fixture.userId);
    const own = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Person starts with own config" }],
      idempotencyKey: "reuse-own",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    const started = await startPersonalQueuedRunFixture(f.store, own.run.id);
    await f.store.commitRunnerEvent({
      environmentId: fixture.environmentId,
      runnerId: fixture.runnerId,
      runnerBootId: started.runnerBootId,
      event: pendingEvent({
        type: "run.completed",
        environmentId: fixture.environmentId,
        threadId: fixture.threadId,
        runId: own.run.id,
        bindingGeneration: started.bindingGeneration,
        ordinal: 1,
        data: { status: "completed" },
      }),
    });

    // A connected agent with `everything` writes into the same task: personalContext stays true,
    // so the live provider session is reused instead of cold-starting a replacement.
    const sent = await f.store.enqueueThreadInput({
      content: [{ type: "text", text: "Connected agent follow-up" }],
      idempotencyKey: "reuse-agent",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { connectionId: agent.id, kind: "connection" },
      threadId: fixture.threadId,
    });
    if (!sent.run || !sent.command) throw new Error("Expected connected agent Run");
    expect(sent.run.providerSessionId).toBe(own.run.providerSessionId);
    const agentStarted = await startPersonalQueuedRunFixture(f.store, sent.run.id);
    const dispatch = await f.store.loadRunDispatchContext(sent.command.id);
    expect(dispatch.personalContext).toBe(true);
    expect(dispatch.lineage.personLineage).toBe(false);
    expect(dispatch.run.providerSessionId).toBe(own.run.providerSessionId);
    await f.store.commitRunnerEvent({
      environmentId: fixture.environmentId,
      runnerId: fixture.runnerId,
      runnerBootId: agentStarted.runnerBootId,
      event: pendingEvent({
        type: "run.completed",
        environmentId: fixture.environmentId,
        threadId: fixture.threadId,
        runId: sent.run.id,
        bindingGeneration: agentStarted.bindingGeneration,
        ordinal: 1,
        data: { status: "completed" },
      }),
    });
    const personAfter = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Person writes again" }],
      idempotencyKey: "reuse-person-after",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    expect(personAfter.run.providerSessionId).toBe(own.run.providerSessionId);
  });

  it("ignores a cancelled input whose Run ended before start while still narrowing on unknown delivery", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.createRunFixture("lineage-cancelled-unknown");
    const agent = await connectedAgent(f, fixture.userId);
    const own = await f.enqueueHumanTrigger({
      content: [{ type: "text", text: "Start" }],
      idempotencyKey: "cancelled-unknown-start",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    await finish(f, fixture, own.run);
    const sent = await f.store.enqueueThreadInput({
      content: [{ type: "text", text: "Steered from agent" }],
      idempotencyKey: "cancelled-unknown-agent",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { connectionId: agent.id, kind: "connection" },
      threadId: fixture.threadId,
    });
    // Cancelled before any Run claimed or steered it: never reached the model.
    await f.database
      .updateTable("threadInputs")
      .set({
        cancelReason: "cancelled-before-claim",
        deliveredAt: null,
        runId: null,
        state: "cancelled",
        steerCommandId: null,
      })
      .where("messageId", "=", sent.message.id)
      .execute();
    expect(
      (await threadContextLineage(f.database, fixture.threadId, fixture.userId)).personLineage,
    ).toBe(true);
    // Cancelled because the Run ended before start (engine never launched): never reached the model.
    await f.database
      .updateTable("threadInputs")
      .set({
        cancelReason: "run-ended-before-start",
        deliveredAt: null,
        runId: sent.run?.id ?? own.run.id,
        state: "cancelled",
        steerCommandId: null,
      })
      .where("messageId", "=", sent.message.id)
      .execute();
    expect(
      (await threadContextLineage(f.database, fixture.threadId, fixture.userId)).personLineage,
    ).toBe(true);
    // Cancelled after delivery may have started (delivery unknown): must narrow lineage.
    await f.database
      .updateTable("threadInputs")
      .set({
        cancelReason: "run-ended-delivery-unknown",
        runId: sent.run?.id ?? own.run.id,
        state: "cancelled",
      })
      .where("messageId", "=", sent.message.id)
      .execute();
    expect(
      (await threadContextLineage(f.database, fixture.threadId, fixture.userId)).personLineage,
    ).toBe(false);
  });

  it("treats a chat only the person speaks in as keeping personal context while still a chat, and an anyone chat as dropping both", async ({
    storeFixture: f,
  }) => {
    const meBridge = await f.createBridgeFixture("lineage-me-chat", { senders: "owner" });
    await f.database
      .updateTable("threads")
      .set({ originConnectionId: meBridge.bridge.id })
      .where("id", "=", meBridge.fixture.thread.id)
      .execute();
    expect(
      await threadContextLineage(f.database, meBridge.fixture.thread.id, meBridge.fixture.userId),
    ).toEqual({
      fromChat: true,
      personLineage: false,
      personalContext: true,
    });

    const anyoneBridge = await f.createBridgeFixture("lineage-anyone-chat", {
      conversation: { id: "C-lineage-anyone", name: "#lineage-anyone" },
      senders: "anyone",
    });
    await f.database
      .updateTable("threads")
      .set({ originConnectionId: anyoneBridge.bridge.id })
      .where("id", "=", anyoneBridge.fixture.thread.id)
      .execute();
    expect(
      await threadContextLineage(
        f.database,
        anyoneBridge.fixture.thread.id,
        anyoneBridge.fixture.userId,
      ),
    ).toEqual({
      fromChat: true,
      personLineage: false,
      personalContext: false,
    });
  });
});
