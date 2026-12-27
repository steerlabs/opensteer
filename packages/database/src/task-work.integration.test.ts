import { createId, idleTaskWork, type RunId, type ThreadId } from "@opensteer/core";
import { personalShellSettledTasks } from "@opensteer/protocol/personal-sync";
import { sql } from "kysely";
import { expect } from "vitest";
import { expectPublishedTaskWork } from "./personal-state.test-support.js";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import {
  countTaskWindowQuery,
  readPersonalTaskPage,
  taskWindowQuery,
} from "./personal-task-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { withPersonalReadTransaction } from "./personal-transaction.js";
import { cancelPending } from "./request-cancellation.js";
import { readPersonalShellSnapshot } from "./snapshot-store.js";
import {
  describeStore,
  pendingEvent,
  testModelSelection,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { traceStatements } from "./trace-statements.test-support.js";
import { readTaskWork, readTaskWorkClosure } from "./task-work.js";
import { TriggerStore } from "./trigger-store.js";

async function startTrigger(
  storeFixture: StoreFixture,
  fixture: Awaited<ReturnType<StoreFixture["createRunFixture"]>>,
) {
  const { database, store } = storeFixture;
  const triggers = new TriggerStore(database);
  const { trigger } = await triggers.create({
    actorThreadId: null,
    anchorThreadId: fixture.threadId,
    createdBy: fixture.userId,
    idempotencyKey: "task-work-schedule",
    name: "Task work schedule",
    script: { interpreter: null, text: "console.log('scheduled')" },
    source: {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
    },
  });
  const occurrence = await triggers.enqueueManual({
    actorThreadId: null,
    ownerId: fixture.userId,
    triggerId: trigger.id,
  });
  await store.claimCommand(occurrence.commandId, "task-work-dispatcher");
  await triggers.startExecution({
    commandId: occurrence.commandId,
    runnerBootId: "task-work-boot",
    runnerId: fixture.runnerId,
  });
  return occurrence.id;
}

describeStore("Task work", (it) => {
  it("uses the task rows already read for work summaries and complete page counts", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const f = await createRunFixture("complete page");
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true })
      .where("id", "=", f.threadId)
      .execute();
    const statements = await traceStatements(async () => {
      const shell = await readPersonalShellSnapshot(database, { viewerId: f.userId });
      if (shell.kind !== "snapshot") throw new Error("Expected a shell snapshot");
      expect(shell.snapshot.taskCounts).toEqual({ active: 0, open: 1 });
      const page = await readPersonalTaskPage(database, { viewerId: f.userId, window: "recent" });
      expect(page.totalItems).toBe(1);
      expect(page.tasks[0]).toMatchObject({ id: f.threadId, inputQueuePaused: true });
    });
    expect(
      statements.filter((text) =>
        /\) task_window\b|left join threads t on t\.id = roots\.id/iu.test(text),
      ),
    ).toHaveLength(0);
  });

  it("publishes an idle trigger anchor as its delegated subtree works, reports a stop, asks and settles", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture, createTaskForOwner } = storeFixture;
    const f = await createRunFixture("task-work-anchor");
    await database
      .updateTable("threads")
      .set({ askedAt: new Date("2000-01-01") })
      .where("id", "=", f.threadId)
      .execute();
    for (let index = 0; index < personalShellSettledTasks; index++)
      await createTaskForOwner(f.userId, `task-work-recent-${index}`);

    const occurrenceId = await startTrigger(storeFixture, f);
    const shell = async () => {
      const cut = await readPersonalShellSnapshot(database, { viewerId: f.userId });
      if (cut.kind !== "snapshot") throw new Error("Expected a shell snapshot");
      return cut.snapshot;
    };
    expect((await shell()).tasks.map(({ id }) => id)).not.toContain(f.threadId);

    const delegate = (
      title: string,
      origin: Parameters<typeof store.delegateThread>[0]["origin"],
    ) =>
      store.delegateThread({
        accessMode: f.thread.accessMode,
        createdBy: f.userId,
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        idempotencyKey: title,
        modelSelection: testModelSelection,
        origin,
        task: [{ type: "text", text: title }],
        title,
      });
    const child = await delegate("Scheduled work", {
      kind: "trigger",
      occurrenceId,
      parentThreadId: f.threadId,
    });
    const childId = child.thread.id;
    const checkWork = async (counts: typeof idleTaskWork.tasks) => {
      const work = await expectPublishedTaskWork(database, f.threadId, { shell: true });
      expect(work).toEqual({ ...idleTaskWork, tasks: counts });
      const cut = await shell();
      expect(cut.activeTaskIds).toContain(f.threadId);
      expect(cut.taskCounts.active).toBe(cut.activeTaskIds.length);
      expect(cut.tasks.find(({ id }) => id === f.threadId)?.work).toEqual(work);
      expect(cut.recentTaskIds).not.toContain(f.threadId);
    };
    const working = { ...idleTaskWork.tasks, working: 1 };
    const asking = { ...idleTaskWork.tasks, needsYou: 1 };
    await checkWork(working);
    expect((await expectPublishedTaskWork(database, childId))?.phase).toBe("queued");

    const start = async (runId: RunId, threadId: ThreadId) => {
      const active = await startPersonalQueuedRunFixture(store, runId);
      let ordinal = 1;
      return (event: Pick<Parameters<typeof pendingEvent>[0], "type" | "data">) =>
        store.commitRunnerEvent({
          environmentId: f.environmentId,
          runnerId: f.runnerId,
          runnerBootId: active.runnerBootId,
          event: pendingEvent({
            ...event,
            environmentId: f.environmentId,
            bindingGeneration: active.bindingGeneration,
            runId,
            threadId,
            ordinal: ordinal++,
          } as Parameters<typeof pendingEvent>[0]),
        });
    };
    const childEvent = await start(child.run.id, childId);
    await checkWork(working);
    const grandchild = await delegate("Nested work", {
      kind: "run",
      parentRunId: child.run.id,
      parentThreadId: childId,
    });
    const grandchildEvent = await start(grandchild.run.id, grandchild.thread.id);
    const anchorPublication = async () =>
      (
        await database
          .selectFrom("clientChanges")
          .select("sequence")
          .where("scopeKey", "=", `thread:${f.threadId}`)
          .where("entityKind", "=", "thread")
          .where("entityId", "=", f.threadId)
          .orderBy("sequence", "desc")
          .executeTakeFirstOrThrow()
      ).sequence;
    const beforePhaseChange = await anchorPublication();
    await grandchildEvent({ type: "run.phase", data: { phase: "background" } });
    expect((await expectPublishedTaskWork(database, grandchild.thread.id))?.phase).toBe(
      "background",
    );
    expect(await anchorPublication()).toBe(beforePhaseChange);
    await childEvent({ type: "run.completed", data: { status: "completed" } });
    await checkWork(working);
    expect((await expectPublishedTaskWork(database, childId))?.tasks).toEqual(working);
    const anchorRevision = async () =>
      (
        await database
          .selectFrom("threads")
          .select("revision")
          .where("id", "=", f.threadId)
          .executeTakeFirstOrThrow()
      ).revision;
    const revision = await anchorRevision();
    await grandchildEvent({ type: "run.interrupted", data: { status: "interrupted" } });
    // The stopped Run owes its parent a result until the return is delivered.
    expect(
      await database
        .selectFrom("delegations")
        .select(["status", "resultStatus", "resultText"])
        .where("id", "=", grandchild.assignment.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      status: "cancelled",
      resultStatus: "pending",
      resultText: "The task was stopped.",
    });
    await checkWork(working);
    expect((await expectPublishedTaskWork(database, childId))?.tasks).toEqual(working);
    expect(await anchorRevision()).toBe(revision);

    const next = await store.enqueueThreadInput({
      requestedBy: f.userId,
      threadId: childId,
      idempotencyKey: "work-child-followup",
      policy: "queue",
      source: { kind: "human" },
      content: [{ type: "text", text: "Continue the scheduled work" }],
    });
    if (!next.run) throw new Error("Expected a follow-up Run");
    const nextEvent = await start(next.run.id, childId);
    await checkWork(working);
    const { request } = await store.requests.create({
      callId: "task-work-question",
      kind: "person.question",
      mode: "durable",
      originatingRunId: next.run.id,
      originatingThreadId: childId,
      requestedBy: f.userId,
      requiredActor: "requester",
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Continue?",
        fields: [
          { id: "answer", prompt: "Ready?", secret: false, custom: true, multiSelect: false },
        ],
      },
    });
    await checkWork(asking);
    await store.drainAssignmentReturn(grandchild.assignment.id);
    expect((await expectPublishedTaskWork(database, childId))?.tasks).toEqual(idleTaskWork.tasks);
    await checkWork(asking);
    await commitPersonalMutation(database, (tx) =>
      cancelPending(tx, { reason: "run-ended", requestIds: [request.id], resolvedAt: new Date() }),
    );
    await checkWork(working);
    await nextEvent({ type: "run.completed", data: { status: "completed" } });
    // No Runner accepted the stop notice mid-reply. Its queued Run still owes the child that input.
    await checkWork(working);
    expect((await expectPublishedTaskWork(database, childId))?.phase).toBe("queued");
    const queued = await database
      .selectFrom("runs")
      .innerJoin("delegations", "delegations.resultMessageId", "runs.seedInputId")
      .select("runs.id")
      .where("runs.threadId", "=", childId)
      .where("runs.status", "=", "queued")
      .where("delegations.id", "=", grandchild.assignment.id)
      .executeTakeFirstOrThrow();
    const returned = await start(queued.id, childId);
    await returned({ type: "run.completed", data: { status: "completed" } });
    await checkWork(working);
    expect((await expectPublishedTaskWork(database, childId))?.phase).toBe("none");
    await store.drainAssignmentReturn(child.assignment.id);
    expect(await expectPublishedTaskWork(database, f.threadId, { shell: true })).toEqual(
      idleTaskWork,
    );
    expect((await shell()).activeTaskIds).not.toContain(f.threadId);
  }, 60_000);

  // An agent's visibility of children and Requests is covered where the MCP reads it:
  // apps/host/src/mcp/lineage-visibility.integration.test.ts.
  it("reads cycle-safe closures", async ({ storeFixture }) => {
    const { database, store, startRunFixture } = storeFixture;
    const f = await startRunFixture("task-work-cycle");
    const child = await store.delegateThread({
      accessMode: f.thread.accessMode,
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "cycle-child",
      modelSelection: testModelSelection,
      origin: { kind: "run", parentRunId: f.run.id, parentThreadId: f.threadId },
      task: [{ type: "text", text: "Cyclic work" }],
      title: "Cyclic work",
    });
    await sql`
      insert into delegations (id, initial_input_message_id, objective, origin, status,
        child_run_id, child_thread_id, parent_run_id, parent_thread_id, result_status)
      values (${createId("delegation")}, ${f.run.seedInputId}, 'cycle', 'run', 'open',
        ${f.run.id}, ${f.threadId}, ${child.run.id}, ${child.thread.id}, 'pending')
    `.execute(database);
    await withPersonalReadTransaction(database, async (tx) => {
      const works = await readTaskWorkClosure(tx, [child.thread.id]);
      expect([...works.keys()].sort()).toEqual([child.thread.id, f.threadId].sort());
      expect(works.get(f.threadId)).toMatchObject({ phase: "turn", tasks: { working: 1 } });
      expect(works.get(child.thread.id)).toMatchObject({ phase: "queued", tasks: { working: 1 } });
      const absent = createId("thread");
      expect((await readTaskWork(tx, [absent])).get(absent)).toEqual(idleTaskWork);
    });
  });

  it("shows a bound Run stopping until its interrupt command fails", async ({ storeFixture }) => {
    const { database, store, startRunFixture } = storeFixture;
    const f = await startRunFixture("task-work-stopping");
    const work = () => expectPublishedTaskWork(database, f.threadId, { shell: true });
    await expect(work()).resolves.toMatchObject({ phase: "turn" });
    const { command } = await store.enqueueRunnerControl({
      idempotencyKey: "task-work-interrupt",
      requestedBy: f.userId,
      runId: f.run.id,
      threadId: f.threadId,
      type: "run.interrupt",
    });
    expect(command.status).toBe("pending");
    await expect(work()).resolves.toMatchObject({ phase: "stopping" });
    const dispatched = await store.claimCommand(command.id, "task-work-stop-dispatcher");
    expect(dispatched?.command.status).toBe("dispatched");
    await expect(work()).resolves.toMatchObject({ phase: "stopping" });
    await store.failCommand(command.id, "The Runner refused the interrupt");
    await expect(work()).resolves.toMatchObject({ phase: "turn" });
    await expect(
      database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", f.run.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "running" });
  });

  it("publishes a cancellation drain's interrupt for a bound worker", async ({ storeFixture }) => {
    const { database, store, startRunFixture } = storeFixture;
    const f = await startRunFixture("task-work-assignment-cancel");
    const worker = await store.delegateThread({
      accessMode: f.thread.accessMode,
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "worker-to-cancel",
      modelSelection: testModelSelection,
      origin: { kind: "run", parentRunId: f.run.id, parentThreadId: f.threadId },
      task: [{ type: "text", text: "Work to cancel" }],
      title: "Worker to cancel",
    });
    await startPersonalQueuedRunFixture(store, worker.run.id);
    expect((await expectPublishedTaskWork(database, worker.thread.id))?.phase).toBe("turn");
    const stopped = await store.cancelAssignment({
      assignmentId: worker.assignment.id,
      requestedBy: f.userId,
      idempotencyKey: "cancel-worker",
    });
    expect(stopped.interruptCommands).toHaveLength(1);
    expect((await expectPublishedTaskWork(database, worker.thread.id))?.phase).toBe("stopping");
  });

  it("uses the active and outstanding-parent partial indexes for pages and counts", async ({
    storeFixture,
  }) => {
    const { database, store, startRunFixture } = storeFixture;
    const f = await startRunFixture("task-work-plan");
    const child = await store.delegateThread({
      accessMode: f.thread.accessMode,
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "plan-child",
      modelSelection: testModelSelection,
      origin: { kind: "run", parentRunId: f.run.id, parentThreadId: f.threadId },
      task: [{ type: "text", text: "Active work" }],
      title: "Active work",
    });
    await sql`
      with history as (
        insert into runs (id, thread_id, environment_id, harness_instance_id, model_selection,
          access_mode, activation_input_id, seed_input_id, causal_chain_id, requested_by,
          actor_principal_id, authority_source, run_ordinal, status, completed_at)
        select 'closed-run-' || n, thread_id, environment_id, harness_instance_id, model_selection,
          access_mode, activation_input_id, seed_input_id, causal_chain_id, requested_by,
          actor_principal_id, authority_source, run_ordinal + n, 'completed', now()
        from runs cross join generate_series(1, 5000) n where id = ${child.run.id}
        returning id, seed_input_id
      )
      insert into delegations (id, initial_input_message_id, objective, origin, status,
        child_run_id, child_thread_id, parent_run_id, parent_thread_id, result_status)
      select 'closed-' || id, seed_input_id, 'finished', 'run', 'completed',
        id, ${child.thread.id}, ${f.run.id}, ${f.threadId}, 'delivered'
      from history
    `.execute(database);
    await sql`
      insert into threads (id, lineage_root_thread_id, purpose, title, icon_source, color,
        environment_id, harness_instance_id, model_selection, created_by, created_by_principal_id)
      select 'settled-' || n, 'settled-' || n, 'task', 'Settled task', icon_source, color,
        environment_id, harness_instance_id, model_selection, created_by, created_by_principal_id
      from threads cross join generate_series(1, 5000) n where id = ${f.threadId}
    `.execute(database);
    await sql`analyze threads, delegations`.execute(database);
    await withPersonalReadTransaction(database, async (tx) => {
      for (const query of [
        taskWindowQuery(tx, { viewerId: f.userId, window: "active", limit: 50 }),
        countTaskWindowQuery(tx, f.userId, "active"),
      ]) {
        const plan = await sql<{ "QUERY PLAN": string }>`explain (costs off) ${query}`.execute(tx);
        const scans = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(scans).toContain("delegations_outstanding_parent");
        expect(scans).toContain("threads_current_active");
        expect(scans).not.toMatch(/\bSeq Scan on (?:delegations|threads)\b/u);
      }
    });
    const page = await readPersonalTaskPage(database, { viewerId: f.userId, window: "active" });
    expect(page.totalItems).toBe(1);
    expect(page.tasks[0]).toMatchObject({
      id: f.threadId,
      work: { phase: "turn", tasks: { working: 1 } },
    });
  });
});
