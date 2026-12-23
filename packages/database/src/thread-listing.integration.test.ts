import {
  createId,
  taskLineageMaxDepth,
  type MessageAuthor,
  type RunId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import { readPersonalDetailSnapshot, readPersonalShellSnapshot } from "./snapshot-store.js";
import { jsonValue } from "./store-primitives.js";
import {
  type createStoreFixture,
  describeStore,
  pendingEvent,
  testModelSelection,
} from "./store.integration.test-support.js";
import { delegationAbove, delegationDepth, threadsAbove } from "./thread-lineage.js";

type StoreFixture = Awaited<ReturnType<typeof createStoreFixture>>;
type RunFixture = Awaited<ReturnType<StoreFixture["createRunFixture"]>>;

describeStore("sidebar tasks are tasks with no parent", (it) => {
  /** Delegates from a running Run of `parentThreadId`. */
  function delegator({ store }: Pick<StoreFixture, "store">, f: RunFixture) {
    return (
      from: { readonly runId: RunId; readonly threadId: ThreadId },
      key: string,
      options: { readonly threadId?: ThreadId; readonly topLevel?: boolean } = {},
    ) =>
      store.delegateThread({
        accessMode: "auto",
        createdBy: f.userId,
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        idempotencyKey: key,
        modelSelection: testModelSelection,
        origin: { kind: "run", parentRunId: from.runId, parentThreadId: from.threadId },
        task: [{ type: "text", text: key }],
        title: key,
        ...(options.threadId ? { threadId: options.threadId } : {}),
        ...(options.topLevel !== undefined ? { topLevel: options.topLevel } : {}),
      });
  }
  async function shellTaskIds(
    { database }: Pick<StoreFixture, "database">,
    viewerId: UserId,
    selectedThreadId?: ThreadId,
  ) {
    const shell = await readPersonalShellSnapshot(database, {
      viewerId,
      ...(selectedThreadId ? { selectedThreadId } : {}),
    });
    if (shell.kind !== "snapshot") throw new Error("Expected a shell snapshot");
    return shell.snapshot.tasks.map(({ id }) => id);
  }
  function shellUpserts({ database }: Pick<StoreFixture, "database">, threadId: ThreadId) {
    return database
      .selectFrom("clientChanges")
      .select("payload")
      .where("scopeKey", "=", "shell")
      .where("entityKind", "=", "task")
      .where("entityId", "=", threadId)
      .where("operation", "=", "upsert")
      .execute();
  }
  function syncState({ database }: Pick<StoreFixture, "database">) {
    return database
      .selectFrom("clientSyncState")
      .select(["sequence", "unreadTaskCount", "pendingRequestsRevision"])
      .executeTakeFirstOrThrow();
  }
  /** The unread tasks by the rule, counted again from the rows. */
  async function recountUnread({ database }: Pick<StoreFixture, "database">) {
    const {
      rows: [row],
    } = await sql<{ count: number }>`select count(*)::int as count from threads t
      left join thread_visits v on v.thread_id=t.id and v.user_id=t.created_by
      where t.purpose='task' and t.parent_thread_id is null and t.status<>'archived'
        and t.removed_at is null and t.latest_run_completed_at is not null
        and (v.last_visited_at is null or t.latest_run_completed_at>v.last_visited_at)`.execute(
      database,
    );
    return row!.count;
  }
  async function placement({ database }: Pick<StoreFixture, "database">, threadId: ThreadId) {
    return database
      .selectFrom("threads")
      .select(["parentThreadId", "lineageRootThreadId", "purpose"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
  }
  /** A task placed inside `parentThreadId`, or at the top, with no work yet. */
  async function taskInside(
    { store }: Pick<StoreFixture, "store">,
    f: RunFixture,
    parentThreadId: ThreadId | null,
    key: string,
  ) {
    const { thread } = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: key,
      modelSelection: testModelSelection,
      ...(parentThreadId ? { parentThreadId } : {}),
      title: key,
    });
    return thread.id;
  }
  async function startDelegatedRun(
    fixture: StoreFixture,
    run: { readonly id: RunId; readonly threadId: ThreadId },
  ) {
    await startPersonalQueuedRunFixture(fixture.store, run.id, `boot-${run.id}`);
    return { runId: run.id, threadId: run.threadId };
  }

  it("lists a person's top-level task and keeps a task they create inside one out", async ({
    storeFixture,
  }) => {
    const { createRunFixture, store } = storeFixture;
    const f = await createRunFixture("person-tasks");
    expect(f.thread.listed).toBe(true);
    expect(await shellTaskIds(storeFixture, f.userId)).toContain(f.thread.id);
    expect(await shellUpserts(storeFixture, f.thread.id)).toMatchObject([
      { payload: { id: f.thread.id } },
    ]);
    const inside = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "inside",
      modelSelection: testModelSelection,
      parentThreadId: f.thread.id,
      title: "Inside",
    });
    expect(inside.thread.listed).toBe(false);
    expect(await placement(storeFixture, inside.thread.id)).toEqual({
      parentThreadId: f.thread.id,
      lineageRootThreadId: f.thread.lineageRootThreadId,
      purpose: "task",
    });
    expect(await shellTaskIds(storeFixture, f.userId)).not.toContain(inside.thread.id);
    expect(await shellUpserts(storeFixture, inside.thread.id)).toEqual([]);
  });

  it("keeps a delegated task inside its delegator: off the shell, never unread there, listed false", async ({
    storeFixture,
  }) => {
    const { startRunFixture, database } = storeFixture;
    const f = await startRunFixture("nested-child");
    const delegate = delegator(storeFixture, f);
    const child = await delegate({ runId: f.run.id, threadId: f.thread.id }, "nested");
    expect(child.thread.listed).toBe(false);
    expect(child.thread.parentThreadId).toBe(f.thread.id);
    expect(await shellTaskIds(storeFixture, f.userId)).not.toContain(child.thread.id);
    expect(await shellUpserts(storeFixture, child.thread.id)).toEqual([]);
    // News in the child is never unread in the shell: only sidebar tasks count.
    const before = await syncState(storeFixture);
    await database
      .updateTable("threads")
      .set({ latestRunCompletedAt: new Date() })
      .where("id", "=", child.thread.id)
      .execute();
    expect(await recountUnread(storeFixture)).toBe(before.unreadTaskCount);
  });

  it("places Voice's delegated work at the top, whatever seeded the Run, and returns its result to Voice", async ({
    storeFixture,
  }) => {
    const { startRunFixture, database, runDelegatedTurn, store } = storeFixture;
    const f = await startRunFixture("voice");
    await database
      .updateTable("threads")
      .set({ purpose: "voice" })
      .where("id", "=", f.thread.id)
      .execute();
    expect(await shellTaskIds(storeFixture, f.userId)).not.toContain(f.thread.id);
    const delegate = delegator(storeFixture, f);
    const voice = { runId: f.run.id, threadId: f.thread.id };
    const asked = await delegate(voice, "asked");
    expect(asked.thread.listed).toBe(true);
    expect(await placement(storeFixture, asked.thread.id)).toEqual({
      parentThreadId: null,
      lineageRootThreadId: f.thread.lineageRootThreadId,
      purpose: "task",
    });
    expect(await shellTaskIds(storeFixture, f.userId)).toContain(asked.thread.id);
    expect(await shellUpserts(storeFixture, asked.thread.id)).toMatchObject([
      { payload: { id: asked.thread.id, title: asked.thread.title } },
    ]);
    // Nothing about who seeded the Voice Run nests the work under the hidden Voice Thread.
    const authors: MessageAuthor[] = [
      { kind: "platform", cause: "assignment-result" },
      { kind: "agent", displayName: "Worker", runId: f.run.id, threadId: f.thread.id },
      {
        kind: "trigger",
        displayName: "Schedule",
        occurrenceId: createId("triggerOccurrence"),
        source: "schedule",
        triggerId: createId("trigger"),
      },
    ];
    for (const author of authors) {
      await database
        .updateTable("messages")
        .set({
          author: jsonValue(author),
          kind: author.kind === "platform" ? "continuation" : "input",
        })
        .where("id", "=", f.run.seedInputId)
        .execute();
      const seeded = await delegate(voice, `seed-${author.kind}`);
      expect(seeded.thread).toMatchObject({ listed: true, parentThreadId: null });
    }
    // The delegation still returns the result to Voice.
    expect(asked.assignment).toMatchObject({ parentThreadId: f.thread.id, status: "open" });
    await runDelegatedTurn(f, asked.run, {
      end: "completed",
      replies: ["Flights compared"],
      suffix: "voice-asked",
    });
    await store.drainAssignmentReturn(asked.assignment.id);
    await expect(
      database
        .selectFrom("delegations")
        .select(["parentThreadId", "resultStatus"])
        .where("id", "=", asked.assignment.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ parentThreadId: f.thread.id, resultStatus: "delivered" });
    await expect(
      database
        .selectFrom("threadInputs")
        .select("threadId")
        .where("idempotencyKey", "=", `assignment-return:${asked.assignment.id}`)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ threadId: f.thread.id });
  });

  it("places a topLevel delegation at the top and still returns its result to the delegator", async ({
    storeFixture,
  }) => {
    const { startRunFixture, database, runDelegatedTurn, store } = storeFixture;
    const f = await startRunFixture("top-level");
    const delegate = delegator(storeFixture, f);
    const from = { runId: f.run.id, threadId: f.thread.id };
    const top = await delegate(from, "top", { topLevel: true });
    expect(top.thread).toMatchObject({
      listed: true,
      parentThreadId: null,
      lineageRootThreadId: f.thread.lineageRootThreadId,
    });
    expect(await shellTaskIds(storeFixture, f.userId)).toContain(top.thread.id);
    // A retried identical call is the same delegation; `topLevel: false` is no delegation at the top.
    const replay = await delegate(from, "top", { topLevel: true });
    expect(replay).toMatchObject({ wasDuplicate: true, assignment: { id: top.assignment.id } });
    await expect(delegate(from, "top")).rejects.toMatchObject({ code: "conflict" });
    const nested = await delegate(from, "nested", { topLevel: false });
    expect(nested.thread).toMatchObject({ listed: false, parentThreadId: f.thread.id });
    await runDelegatedTurn(f, top.run, {
      end: "completed",
      replies: ["Done at the top"],
      suffix: "top-level",
    });
    await store.drainAssignmentReturn(top.assignment.id);
    await expect(
      database
        .selectFrom("threadInputs")
        .select("threadId")
        .where("idempotencyKey", "=", `assignment-return:${top.assignment.id}`)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ threadId: f.thread.id });
  });

  it("promotes a reused task inside another to the top once, moving its unread and Requests", async ({
    storeFixture,
  }) => {
    const { startRunFixture, store, openLiveRequest, enqueueHumanTrigger } = storeFixture;
    const f = await startRunFixture("promote");
    const delegate = delegator(storeFixture, f);
    const from = { runId: f.run.id, threadId: f.thread.id };
    const helper = await delegate(from, "helper");
    expect(helper.thread.parentThreadId).toBe(f.thread.id);
    await store.cancelAssignment({
      assignmentId: helper.assignment.id,
      requestedBy: f.userId,
      idempotencyKey: "cancel-helper",
    });
    // A pending Request inside the helper: its row names the helper (`via`) while it is inside.
    const inner = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "inner",
      modelSelection: testModelSelection,
      parentThreadId: helper.thread.id,
      title: "Inner",
    });
    const innerTurn = await enqueueHumanTrigger({
      content: [{ type: "text", text: "Ask something" }],
      idempotencyKey: "inner-turn",
      requestedBy: f.userId,
      threadId: inner.thread.id,
    });
    const innerRun = await startPersonalQueuedRunFixture(store, innerTurn.run.id, "inner-boot");
    await openLiveRequest(
      {
        ...f,
        run: innerRun.run,
        threadId: inner.thread.id,
        thread: inner.thread,
        bindingGeneration: innerRun.bindingGeneration,
        runnerBootId: innerRun.runnerBootId,
      },
      createId("request"),
    );
    // News in the helper does not count while it is inside.
    await storeFixture.database
      .updateTable("threads")
      .set({ latestRunCompletedAt: new Date() })
      .where("id", "=", helper.thread.id)
      .execute();
    const before = await syncState(storeFixture);
    expect(before.unreadTaskCount).toBe(await recountUnread(storeFixture));
    expect(await shellUpserts(storeFixture, helper.thread.id)).toEqual([]);

    const promoted = await delegate(from, "promote", {
      threadId: helper.thread.id,
      topLevel: true,
    });
    expect(promoted.thread).toMatchObject({ listed: true, parentThreadId: null });
    expect(await placement(storeFixture, helper.thread.id)).toEqual({
      parentThreadId: null,
      lineageRootThreadId: f.thread.lineageRootThreadId,
      purpose: "task",
    });
    expect(await shellTaskIds(storeFixture, f.userId)).toContain(helper.thread.id);
    const upserts = await shellUpserts(storeFixture, helper.thread.id);
    expect(upserts.length).toBeGreaterThan(0);
    expect(upserts[0]).toMatchObject({ payload: { id: helper.thread.id } });
    const after = await syncState(storeFixture);
    expect(after.unreadTaskCount).toBe(await recountUnread(storeFixture));
    expect(BigInt(after.pendingRequestsRevision)).toBeGreaterThan(
      BigInt(before.pendingRequestsRevision),
    );

    // A second delegation at the top finds it there already: nothing moves again.
    await store.cancelAssignment({
      assignmentId: promoted.assignment.id,
      requestedBy: f.userId,
      idempotencyKey: "cancel-promoted",
    });
    const settled = await syncState(storeFixture);
    const again = await delegate(from, "promote-again", {
      threadId: helper.thread.id,
      topLevel: true,
    });
    expect(again.thread).toMatchObject({ listed: true, parentThreadId: null });
    const later = await syncState(storeFixture);
    expect(later.pendingRequestsRevision).toBe(settled.pendingRequestsRevision);
    expect(later.unreadTaskCount).toBe(await recountUnread(storeFixture));
  });

  it("never moves a task at the top back inside, whatever a later delegation asks", async ({
    storeFixture,
  }) => {
    const { startRunFixture, store } = storeFixture;
    const f = await startRunFixture("no-demotion");
    const delegate = delegator(storeFixture, f);
    const from = { runId: f.run.id, threadId: f.thread.id };
    const top = await delegate(from, "top", { topLevel: true });
    await store.cancelAssignment({
      assignmentId: top.assignment.id,
      requestedBy: f.userId,
      idempotencyKey: "cancel-top",
    });
    const reused = await delegate(from, "reuse", { threadId: top.thread.id });
    expect(reused.thread).toMatchObject({ listed: true, parentThreadId: null });
    expect(await shellTaskIds(storeFixture, f.userId)).toContain(top.thread.id);
  });

  it("never shows Voice or a background job in the shell", async ({ storeFixture }) => {
    const { createRunFixture, store } = storeFixture;
    const f = await createRunFixture("hidden-purposes");
    const created = await Promise.all(
      (["voice", "background-job"] as const).map((purpose) =>
        store.createThread({
          createdBy: f.userId,
          environmentId: f.environmentId,
          harnessInstanceId: f.harnessInstance.id,
          idempotencyKey: `hidden-${purpose}`,
          modelSelection: testModelSelection,
          purpose,
          title: purpose,
        }),
      ),
    );
    for (const { thread } of created) {
      expect(thread).toMatchObject({ listed: false, parentThreadId: null });
      expect(await shellUpserts(storeFixture, thread.id)).toEqual([]);
      expect(await shellTaskIds(storeFixture, f.userId, thread.id)).not.toContain(thread.id);
    }
  });

  it("keeps a selected task inside another out of the shell, served by its own scope", async ({
    storeFixture,
  }) => {
    const { startRunFixture, database } = storeFixture;
    const f = await startRunFixture("selected-nested");
    const child = await delegator(storeFixture, f)(
      { runId: f.run.id, threadId: f.thread.id },
      "selected",
    );
    const shell = await shellTaskIds(storeFixture, f.userId, child.thread.id);
    expect(shell).toContain(f.thread.id);
    expect(shell).not.toContain(child.thread.id);
    const detail = await readPersonalDetailSnapshot(database, {
      viewerId: f.userId,
      scope: { kind: "thread", threadId: child.thread.id },
    });
    if (detail.kind !== "snapshot") throw new Error("Expected a detail snapshot");
    expect(detail.snapshot.thread.thread).toMatchObject({
      id: child.thread.id,
      listed: false,
      parentThreadId: f.thread.id,
    });
  });

  it("counts delegators above a task at the top while its delegation is open", async ({
    storeFixture,
  }) => {
    const { startRunFixture, database, store } = storeFixture;
    const f = await startRunFixture("depth");
    const delegate = delegator(storeFixture, f);
    expect(await delegationDepth(database, f.thread.id)).toBe(0);
    // A chain of delegations at the top, each Thread with no parent.
    let from = { runId: f.run.id, threadId: f.thread.id };
    const chain: ThreadId[] = [];
    for (let level = 1; level <= 6; level++) {
      const next = await delegate(from, `top-${level}`, { topLevel: true });
      expect(next.thread.parentThreadId).toBeNull();
      expect(await delegationDepth(database, next.thread.id)).toBe(level);
      chain.push(next.thread.id);
      from = await startDelegatedRun(storeFixture, next.run);
    }

    // A closed delegation no longer puts its delegator above.
    const first = await database
      .selectFrom("delegations")
      .select("id")
      .where("childThreadId", "=", chain[0]!)
      .executeTakeFirstOrThrow();
    await store.cancelAssignment({
      assignmentId: first.id,
      requestedBy: f.userId,
      idempotencyKey: "close-first",
    });
    expect(await delegationDepth(database, chain[0]!)).toBe(0);
  });

  it("counts a mixed chain of tasks inside and at the top alike", async ({ storeFixture }) => {
    const { startRunFixture, database } = storeFixture;
    const f = await startRunFixture("depth-mixed");
    const delegate = delegator(storeFixture, f);
    let from = { runId: f.run.id, threadId: f.thread.id };
    const above: ThreadId[] = [f.thread.id];
    for (let level = 1; level <= 6; level++) {
      const next = await delegate(from, `mixed-${level}`, { topLevel: level % 2 === 0 });
      expect(next.thread.parentThreadId).toBe(level % 2 === 0 ? null : from.threadId);
      expect(await delegationDepth(database, next.thread.id)).toBe(level);
      // Nearest first, by parent or by open delegation alike, never the Thread itself.
      expect(await threadsAbove(database, next.thread.id)).toEqual(above);
      above.unshift(next.thread.id);
      from = await startDelegatedRun(storeFixture, next.run);
    }
  });

  it("counts a reused task by the delegator it works for, not only the task it sits in", async ({
    storeFixture,
  }) => {
    const { startRunFixture, database, store } = storeFixture;
    const f = await startRunFixture("depth-reused");
    const delegate = delegator(storeFixture, f);
    const top = { runId: f.run.id, threadId: f.thread.id };
    // A finished helper sitting inside the top task.
    const helper = await delegate(top, "helper");
    await store.cancelAssignment({
      assignmentId: helper.assignment.id,
      requestedBy: f.userId,
      idempotencyKey: "finish-helper",
    });
    expect(await delegationDepth(database, helper.thread.id)).toBe(1);
    // A deeper task gives it new work: it is now as deep as that delegator makes it.
    let from = top;
    for (let level = 1; level < 6; level++) {
      const next = await delegate(from, `deep-${level}`);
      from = await startDelegatedRun(storeFixture, next.run);
    }
    const reused = await delegate(from, "reuse-helper", { threadId: helper.thread.id });
    expect(reused.thread.parentThreadId).toBe(f.thread.id);
    const above = await delegationAbove(database, helper.thread.id);
    expect(above.depth).toBe(6);
    expect(new Set(above.threadIds).size).toBe(above.threadIds.length);
    expect(above.threadIds).toEqual(expect.arrayContaining([f.thread.id, from.threadId]));
    expect(above.threadIds).toHaveLength(6);
    expect(above.runIds).toContain(from.runId);
  });

  it("reads a deep lineage with two tasks above every task, and still finds a loop in it", async ({
    storeFixture,
  }) => {
    const { startRunFixture, database } = storeFixture;
    const f = await startRunFixture("depth-two-parents");
    const from = { runId: f.run.id, threadId: f.thread.id };
    const { assignment } = await delegator(storeFixture, f)(from, "template");
    // Real delegations would need a Run each; only who works for whom matters here.
    const worksFor = (childThreadId: ThreadId, parentThreadId: ThreadId) =>
      database.transaction().execute(async (tx) => {
        await sql`set local session_replication_role = replica`.execute(tx);
        await sql`insert into delegations
          select (jsonb_populate_record(template, jsonb_build_object(
            'id', ${createId("delegation")}::text,
            'child_thread_id', ${childThreadId}::text,
            'child_run_id', ${createId("run")}::text,
            'initial_input_message_id', ${createId("message")}::text,
            'parent_thread_id', ${parentThreadId}::text,
            'parent_run_id', ${createId("run")}::text
          ))).*
          from delegations template where template.id = ${assignment.id}`.execute(tx);
      });
    const pair = async (level: number, above: readonly [ThreadId, ThreadId] | null) =>
      [
        await taskInside(storeFixture, f, above?.[0] ?? null, `left-${level}`),
        await taskInside(storeFixture, f, above?.[1] ?? null, `right-${level}`),
      ] as const;
    // Each task sits inside one task of the level above and works for the other: 2^64 ways up.
    const top = await pair(0, null);
    let above = top;
    let deepest = top;
    for (let level = 1; level <= taskLineageMaxDepth; level++) {
      above = deepest;
      deepest = await pair(level, above);
      await worksFor(deepest[0], above[1]);
      await worksFor(deepest[1], above[0]);
    }
    const read = await delegationAbove(database, deepest[0]);
    expect(read.depth).toBe(taskLineageMaxDepth);
    expect(new Set(read.threadIds.slice(0, 2))).toEqual(new Set(above));
    expect(new Set(read.threadIds.slice(-2))).toEqual(new Set(top));
    expect(read.threadIds).toHaveLength(2 * taskLineageMaxDepth);
    expect(new Set(read.threadIds).size).toBe(read.threadIds.length);
    // One Run above the task itself, and one above each of the two tasks at every level but the top.
    expect(read.runIds).toHaveLength(2 * taskLineageMaxDepth - 1);

    await worksFor(top[0], deepest[0]);
    await expect(delegationAbove(database, deepest[0])).rejects.toMatchObject({
      code: "internal",
      message: "Thread lineage contains a cycle",
    });
  }, 60_000);

  for (const topLevel of [false, true]) {
    it(`refuses a task delegating back to an idle task above it (${topLevel ? "at the top" : "inside"}), so no loop forms`, async ({
      storeFixture,
    }) => {
      const { startRunFixture, database, store } = storeFixture;
      const f = await startRunFixture(`no-loop-${topLevel}`);
      // A and B share an access mode, so B could otherwise reuse A (`assertLineageCompatibleReuse`).
      await database
        .updateTable("threads")
        .set({ accessMode: "auto" })
        .where("id", "=", f.thread.id)
        .execute();
      const delegate = delegator(storeFixture, f);
      const a = { runId: f.run.id, threadId: f.thread.id };
      const b = await delegate(a, "b", { topLevel });
      expect(b.thread.parentThreadId).toBe(topLevel ? null : a.threadId);
      const fromB = await startDelegatedRun(storeFixture, b.run);
      // A's Run ends while B still works for it: A is idle, its delegation to B open.
      const { nextRunnerOrdinal } = await database
        .selectFrom("runs")
        .select("nextRunnerOrdinal")
        .where("id", "=", a.runId)
        .executeTakeFirstOrThrow();
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          data: { status: "completed" },
          environmentId: f.environmentId,
          ordinal: nextRunnerOrdinal,
          runId: a.runId,
          threadId: a.threadId,
          type: "run.completed",
        }),
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
      });
      expect(
        await database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", a.runId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "completed" });
      expect(b.assignment).toMatchObject({ parentThreadId: a.threadId, status: "open" });

      for (const options of [{ threadId: a.threadId }, { threadId: a.threadId, topLevel: true }]) {
        await expect(
          delegate(fromB, `loop-${options.topLevel ?? false}`, options),
        ).rejects.toMatchObject({
          code: "conflict",
          message: `Task ${a.threadId} is above this task. Send to it with opensteer_task_send instead.`,
        });
      }
      // Nothing was written: A stays where it was, and the lineage still reads.
      expect(await placement(storeFixture, a.threadId)).toMatchObject({ parentThreadId: null });
      expect(await threadsAbove(database, a.threadId)).toEqual([]);
      expect(await delegationDepth(database, a.threadId)).toBe(0);
      expect(await threadsAbove(database, b.thread.id)).toEqual([a.threadId]);
      expect(await delegationDepth(database, b.thread.id)).toBe(1);
      await expect(
        database
          .selectFrom("delegations")
          .select("id")
          .where("childThreadId", "=", a.threadId)
          .execute(),
      ).resolves.toEqual([]);
    });
  }

  it("refuses an automation's own task below a task at the deepest level", async ({
    storeFixture,
  }) => {
    const { startRunFixture, database, triggers } = storeFixture;
    const f = await startRunFixture("depth-trigger");
    const levels = [f.thread.id];
    for (let level = 1; level <= taskLineageMaxDepth; level++)
      levels.push(await taskInside(storeFixture, f, levels.at(-1)!, `anchor-${level}`));
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "in", levels)
      .execute();
    const ownTask = (anchorThreadId: ThreadId) =>
      triggers.create({
        actorThreadId: anchorThreadId,
        anchorThreadId,
        createdBy: f.userId,
        idempotencyKey: `own-task-${anchorThreadId}`,
        name: "Monitor",
        ownTask: true,
        script: { interpreter: null, text: "console.log('ok')" },
        source: {
          kind: "schedule",
          schedule: { expression: "*/30 * * * *", kind: "cron", timezone: "UTC" },
        },
      });
    await expect(ownTask(levels.at(-1)!)).rejects.toMatchObject({
      code: "conflict",
      details: { maxDelegationDepth: taskLineageMaxDepth },
    });
    // One level up, the same automation gets its own task, inside its anchor.
    const created = await ownTask(levels.at(-2)!);
    expect(await placement(storeFixture, created.trigger.anchorThreadId)).toMatchObject({
      parentThreadId: levels.at(-2)!,
      purpose: "task",
    });
  });
});
