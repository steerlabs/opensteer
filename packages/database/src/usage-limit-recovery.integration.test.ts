import {
  CHATGPT_USAGE_LIMIT_CODE,
  createId,
  harnessUsageLimitFailureCode,
  ModelSelectionSchema,
  usageLimitContinuationCause,
  type RunFailure,
  type RunId,
  type Thread,
} from "@opensteer/core";
import { sql } from "kysely";
import { usageResetGraceMs, type HarnessObservedUsage } from "@opensteer/protocol";
import { expect } from "vitest";
import { initializePluginHistory } from "./migration-replay.test-support.js";
import { migrateToLatest, usageLimitRecoveryMigrationName } from "./migrations.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { threadPathLinks } from "./store-primitives.js";
import {
  describeStore,
  testContinuationIdentity,
  testModelSelection,
  testReadyHarnessCatalog,
  type StoreFixture,
} from "./store.integration.test-support.js";
import {
  admitUsageLimitResume,
  autoArmUsageLimitRecovery,
  autoDisarmUsageLimitRecovery,
  backfillUsageLimitResetAt,
  listLimitRecoveryCandidates,
} from "./usage-limit-recovery-store.js";

const hour = 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A task, and Runs on it that meet their account's usage limit. */
async function limitedTask(fixture: StoreFixture, name = "usage-limit") {
  const { database, store, createRunFixture, enqueueHumanTrigger } = fixture;
  const { thread, userId, environmentId, harnessInstance } = await createRunFixture(name);
  let sends = 0;
  /** Sends a message and starts its Run, as a claim does. */
  const send = async (text: string) => {
    const sent = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text }],
      idempotencyKey: `${name}-send-${++sends}`,
    });
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", sent.run.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({ state: "delivered", runId: sent.run.id })
      .where("messageId", "=", sent.message.id)
      .execute();
    return sent;
  };
  const queue = (text: string) =>
    store.enqueueThreadInput({
      threadId: thread.id,
      requestedBy: userId,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text }],
      idempotencyKey: `${name}-queue-${++sends}`,
    });
  const fail = async (
    runId: RunId,
    options: { readonly endedAt?: number; readonly failure?: Partial<RunFailure> } = {},
  ) => {
    await commitPersonalMutation(database, (tx) =>
      finalizeRunTransaction(tx, {
        runId,
        status: "failed",
        source: "host",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(options.endedAt ?? Date.now()),
        failure: {
          code: harnessUsageLimitFailureCode,
          message: "The usage limit has been reached",
          retryable: false,
          status: "failed",
          ...options.failure,
        },
      }),
    );
  };
  const read = () =>
    database
      .selectFrom("threads")
      .selectAll()
      .where("id", "=", thread.id)
      .executeTakeFirstOrThrow();
  const runs = () =>
    database
      .selectFrom("runs")
      .select(["id", "status", "seedInputId"])
      .where("threadId", "=", thread.id)
      .orderBy("runOrdinal")
      .execute();
  const continuations = () =>
    database
      .selectFrom("messages")
      .select(["id", "kind", "author"])
      .where("threadId", "=", thread.id)
      .where(sql<string>`author->>'cause'`, "=", usageLimitContinuationCause)
      .execute();
  return {
    ...fixture,
    continuations,
    environmentId,
    fail,
    harnessInstance,
    queue,
    read,
    runs,
    send,
    thread,
    userId,
  };
}

/**
 * A task whose Run stopped an hour ago on a limit that resets at `resetMs`, with the messages
 * that waited behind that Run.
 */
async function stoppedTask(
  fixture: StoreFixture,
  resetMs: number,
  options: { readonly name?: string; readonly held?: readonly string[] } = {},
) {
  const task = await limitedTask(fixture, options.name);
  const { run } = await task.send("Build it");
  const held = [];
  for (const text of options.held ?? []) held.push((await task.queue(text)).message.id);
  const resetAt = iso(resetMs);
  await task.fail(run.id, {
    endedAt: Date.now() - hour,
    failure: { usageLimitResetAt: resetAt, providerCode: CHATGPT_USAGE_LIMIT_CODE },
  });
  const set = (autoResume: boolean, idempotencyKey: string, overrides: { resetAt?: string } = {}) =>
    task.store.setThreadLimitRecovery({
      threadId: task.thread.id,
      requestedBy: task.userId,
      runId: run.id,
      resetAt: overrides.resetAt ?? resetAt,
      autoResume,
      idempotencyKey,
    });
  const admit = () =>
    admitUsageLimitResume(task.database, {
      threadId: task.thread.id,
      requestedBy: task.userId,
      runId: run.id,
      resetAt,
    });
  return { ...task, admit, held, resetAt, run, set };
}

/** Moves the reset into the past, as time would. */
async function passReset(task: Awaited<ReturnType<typeof stoppedTask>>) {
  const resetAt = iso(Date.now() - 60_000);
  await sql`update threads set usage_limit_reset_at = ${resetAt},
      limit_recovery = jsonb_set(limit_recovery, '{resetAt}', to_jsonb(${resetAt}::text))
    where id = ${task.thread.id}`.execute(task.database);
  return resetAt;
}

describeStore("a Run that fails on a usage limit", (it) => {
  it("keeps the reset and the provider's code, and holds what waits behind it", async ({
    storeFixture,
  }) => {
    const task = await limitedTask(storeFixture);
    const { run } = await task.send("Build it");
    await task.queue("Then test it");
    const resetMs = Date.now() + 2 * hour;
    await task.fail(run.id, {
      failure: {
        message: `You've hit your limit. Try again at ${iso(resetMs)}.`,
        providerCode: CHATGPT_USAGE_LIMIT_CODE,
      },
    });
    expect(await task.read()).toMatchObject({
      status: "failed",
      failureCode: harnessUsageLimitFailureCode,
      failureProviderCode: CHATGPT_USAGE_LIMIT_CODE,
      usageLimitResetAt: new Date(resetMs),
      limitRecovery: null,
      inputQueuePaused: true,
    });
    expect((await task.runs()).map(({ status }) => status)).toEqual(["failed"]);
  });

  it("belongs to the account it ran on", async ({ storeFixture }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour);
    await task.set(true, "arm");
    const other = await task.store.createHarnessInstance({
      config: {},
      driverKind: task.harnessInstance.driverKind,
      environmentId: task.environmentId,
      name: "Second account",
      stateKind: "isolated",
    });
    await task.store.recordHarnessCatalogs({
      environmentId: task.environmentId,
      catalogs: [testReadyHarnessCatalog(other.id)],
      expectedRevisions: new Map([[other.id, other.runtimeRevision]]),
    });
    const move = async (
      harnessInstanceId: Thread["harnessInstanceId"],
      key: string,
      modelSelection = testModelSelection,
    ) => {
      const session = await task.database
        .selectFrom("providerSessions")
        .select("id")
        .where("threadId", "=", task.thread.id)
        .where("active", "=", true)
        .executeTakeFirst();
      return (
        await task.store.updateThreadExecutionSelection({
          threadId: task.thread.id,
          requestedBy: task.userId,
          harnessInstanceId,
          continuationIdentity: testContinuationIdentity,
          continuation: { expectedProviderSessionId: session?.id ?? null },
          modelSelection,
          idempotencyKey: key,
        })
      ).thread;
    };

    expect(await move(other.id, "switch")).toMatchObject({
      harnessInstanceId: other.id,
      usageLimitResetAt: null,
      failureProviderCode: null,
      limitRecovery: null,
    });
    expect((await listLimitRecoveryCandidates(task.database)).candidates).toEqual([]);
    await expect(task.set(true, "arm-old-account")).rejects.toMatchObject({ code: "conflict" });

    // Back on the limited account its limit still stands; the schedule was given up with the move.
    expect(await move(task.harnessInstance.id, "switch-back")).toMatchObject({
      usageLimitResetAt: task.resetAt,
      limitRecovery: null,
    });

    // Another model on that account gives up the schedule, but not the choice to have none.
    const model = (modelId: string) =>
      ModelSelectionSchema.parse({ ...testModelSelection, modelId });
    await task.set(true, "arm-again");
    expect(await move(task.harnessInstance.id, "model-1", model("other"))).toMatchObject({
      usageLimitResetAt: task.resetAt,
      limitRecovery: null,
    });
    await task.set(false, "call-off");
    expect(await move(task.harnessInstance.id, "model-2", model("third"))).toMatchObject({
      limitRecovery: { autoResume: false },
    });
  });
});

describeStore("setting a task to go on after its limit", (it) => {
  it("arms and calls off a future resume, and replays a repeated command", async ({
    storeFixture,
  }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour);
    const armed = await task.set(true, "arm");
    expect(armed).toMatchObject({
      resumedImmediately: false,
      thread: {
        status: "failed",
        usageLimitResetAt: task.resetAt,
        limitRecovery: { runId: task.run.id, resetAt: task.resetAt, autoResume: true },
      },
    });
    expect(
      await task.database
        .selectFrom("commands")
        .select(["type", "status", "threadId"])
        .where("idempotencyKey", "=", "arm")
        .execute(),
    ).toEqual([
      { type: "thread.limitRecovery.set", status: "succeeded", threadId: task.thread.id },
    ]);
    expect((await task.set(false, "call-off")).thread.limitRecovery).toMatchObject({
      autoResume: false,
    });
    // The repeat reports the task as it is now; it does not arm it again.
    expect((await task.set(true, "arm")).thread.limitRecovery).toMatchObject({ autoResume: false });
    await expect(task.set(false, "arm")).rejects.toMatchObject({ code: "conflict" });
    await expect(
      task.set(true, "before-the-failure", { resetAt: iso(Date.now() - 2 * hour) }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("takes a reset the Host did not know, for the Run and the task", async ({ storeFixture }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour);
    const resetAt = iso(Date.now() + 3 * hour);
    expect((await task.set(true, "later", { resetAt })).thread).toMatchObject({
      usageLimitResetAt: resetAt,
      limitRecovery: { resetAt, autoResume: true },
    });
    const { failure } = await task.database
      .selectFrom("runs")
      .select("failure")
      .where("id", "=", task.run.id)
      .executeTakeFirstOrThrow();
    expect(failure?.usageLimitResetAt).toBe(resetAt);
  });

  it("resumes in the same commit once the reset has passed, and only once", async ({
    storeFixture,
  }) => {
    const task = await stoppedTask(storeFixture, Date.now() - 60_000);
    const resumed = await task.set(true, "resume");
    expect(resumed).toMatchObject({
      resumedImmediately: true,
      thread: { status: "running", usageLimitResetAt: null, limitRecovery: null },
    });
    expect(await task.continuations()).toMatchObject([
      { kind: "continuation", author: { kind: "platform", cause: usageLimitContinuationCause } },
    ]);
    expect((await task.runs()).map(({ status }) => status)).toEqual(["failed", "queued"]);

    // A phone that lost the answer asks again; the schedule's own attempt comes late.
    expect(await task.set(true, "resume")).toMatchObject({
      resumedImmediately: false,
      thread: { status: "running" },
    });
    expect(await task.admit()).toBe(false);
    await expect(task.set(true, "resume-again")).rejects.toMatchObject({ code: "conflict" });
    expect(await task.runs()).toHaveLength(2);
    expect(await task.continuations()).toHaveLength(1);
  });

  it("goes on with the held messages instead of one of its own", async ({ storeFixture }) => {
    const task = await stoppedTask(storeFixture, Date.now() - 60_000, { held: ["Then test it"] });
    expect((await task.read()).inputQueuePaused).toBe(true);
    expect((await task.set(true, "resume")).thread).toMatchObject({
      status: "running",
      inputQueuePaused: false,
    });
    expect(await task.runs()).toMatchObject([
      { status: "failed" },
      { status: "queued", seedInputId: task.held[0] },
    ]);
    expect(await task.continuations()).toEqual([]);
  });

  it("moves the schedule to a newer Run the same limit stops", async ({ storeFixture }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour);
    await task.set(true, "arm");
    const early = await task.send("Try now");
    expect(await task.read()).toMatchObject({
      status: "running",
      usageLimitResetAt: null,
      limitRecovery: { runId: task.run.id },
    });
    expect((await listLimitRecoveryCandidates(task.database)).candidates).toEqual([]);
    const later = iso(Date.now() + 2 * hour);
    await task.fail(early.run.id, { failure: { usageLimitResetAt: later } });
    expect((await task.read()).limitRecovery).toMatchObject({
      runId: early.run.id,
      resetAt: later,
      autoResume: true,
    });

    // With no reset to wait for there is nothing to schedule.
    const unknown = await task.send("And now");
    await task.fail(unknown.run.id);
    expect((await task.read()).limitRecovery).toBeNull();

    // A limit met after the scheduled one had reset is another limit.
    const passed = await stoppedTask(storeFixture, Date.now() + hour, { name: "passed" });
    await passed.set(true, "arm-second");
    await passReset(passed);
    const next = await passed.send("Go on");
    await passed.fail(next.run.id, { failure: { usageLimitResetAt: iso(Date.now() + hour) } });
    expect((await passed.read()).limitRecovery).toBeNull();
  });
});

describeStore("the schedule after a usage limit", (it) => {
  it("arms a task once, and never over the person's own choice", async ({ storeFixture }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour);
    const { candidates } = await listLimitRecoveryCandidates(task.database);
    expect(candidates).toEqual([
      {
        threadId: task.thread.id,
        requestedBy: task.userId,
        latestRunId: task.run.id,
        latestRunCompletedAt: expect.any(Date),
        usageLimitResetAt: new Date(task.resetAt),
        limitRecovery: null,
        parentThreadId: null,
      },
    ]);
    const arm = (resetAt = task.resetAt) =>
      autoArmUsageLimitRecovery(task.database, {
        threadId: task.thread.id,
        runId: task.run.id,
        resetAt,
      });
    expect(await arm(iso(Date.now() + 5 * hour))).toBe(false);
    expect(await arm()).toBe(true);
    expect(await arm()).toBe(false);
    expect((await task.read()).limitRecovery).toMatchObject({
      autoResume: true,
      requestId: "auto",
    });
    expect(
      await autoDisarmUsageLimitRecovery(task.database, {
        threadId: task.thread.id,
        runId: task.run.id,
      }),
    ).toBe(true);
    expect((await task.read()).limitRecovery).toBeNull();

    // A manual schedule (even with an idempotency key named "auto") is never disarmed as automatic.
    await task.set(true, "auto");
    expect(
      await autoDisarmUsageLimitRecovery(task.database, {
        threadId: task.thread.id,
        runId: task.run.id,
      }),
    ).toBe(false);
    expect((await task.read()).limitRecovery).toMatchObject({ autoResume: true });

    await task.set(false, "call-off");
    expect(await arm()).toBe(false);
    expect((await task.read()).limitRecovery).toMatchObject({ autoResume: false });

    // Owner policy persists and rejects other users.
    await expect(
      storeFixture.store.notificationState.setUsageLimitRecoveryPolicy({
        userId: createId("user"),
        policy: { autoResume: true },
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await storeFixture.store.notificationState.setUsageLimitRecoveryPolicy({
      userId: task.userId,
      policy: { autoResume: true },
    });
    expect((await listLimitRecoveryCandidates(task.database)).policy).toEqual({ autoResume: true });
    await storeFixture.store.notificationState.setUsageLimitRecoveryPolicy({
      userId: task.userId,
      policy: { autoResume: false },
    });
    expect((await listLimitRecoveryCandidates(task.database)).policy).toEqual({
      autoResume: false,
    });
  });

  it("resumes at the reset, once, however many ask", async ({ storeFixture }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour);
    await task.set(true, "arm");
    expect(await task.admit()).toBe(false);
    const resetAt = await passReset(task);
    const admit = () =>
      admitUsageLimitResume(task.database, {
        threadId: task.thread.id,
        requestedBy: task.userId,
        runId: task.run.id,
        resetAt,
      });
    expect((await Promise.all([admit(), admit()])).filter(Boolean)).toHaveLength(1);
    expect((await task.runs()).map(({ status }) => status)).toEqual(["failed", "queued"]);
    expect(await task.read()).toMatchObject({ status: "running", limitRecovery: null });
    expect(await task.continuations()).toHaveLength(1);
  });

  it("lets held messages go, and a paused queue with none", async ({ storeFixture }) => {
    for (const held of [true, false]) {
      const task = await stoppedTask(storeFixture, Date.now() + hour, {
        name: `held-${held}`,
        held: held ? ["Then test it"] : [],
      });
      await task.database
        .updateTable("threads")
        .set({ inputQueuePaused: true })
        .where("id", "=", task.thread.id)
        .execute();
      await task.set(true, `arm-${held}`);
      const resetAt = await passReset(task);
      expect(
        await admitUsageLimitResume(task.database, {
          threadId: task.thread.id,
          requestedBy: task.userId,
          runId: task.run.id,
          resetAt,
        }),
      ).toBe(true);
      expect(await task.read()).toMatchObject({ status: "running", inputQueuePaused: false });
      expect(await task.continuations()).toHaveLength(held ? 0 : 1);
    }
  });

  it("learns a reset from the account's reading, for the models its windows stop", async ({
    storeFixture,
  }) => {
    const task = await limitedTask(storeFixture);
    const { run } = await task.send("Build it");
    await task.fail(run.id, { endedAt: Date.now() - 60_000 });
    expect((await task.read()).usageLimitResetAt).toBeNull();
    const { providerId, modelId } = task.thread.modelSelection;
    const other = ModelSelectionSchema.parse({ ...testModelSelection, modelId: "opus" });
    const scoped = (id: typeof modelId, resetMs: number | null) => ({
      label: id,
      resetsAt: resetMs === null ? null : iso(resetMs),
      scope: { kind: "model" as const, providerId, modelId: id },
      usedPercent: 100,
    });
    const learn = (
      windows: HarnessObservedUsage["windows"],
      options: { readonly limitReached?: boolean } = {},
    ) =>
      backfillUsageLimitResetAt(task.database, {
        environmentId: task.environmentId,
        harnessInstanceId: task.harnessInstance.id,
        usage: {
          limitReached: options.limitReached ?? false,
          observedAt: iso(Date.now()),
          windows,
        },
      });
    expect(await learn([])).toEqual([]);
    expect(await learn([scoped(other.modelId, Date.now() + 9 * hour)])).toEqual([]);
    // An account-wide limit with no account-wide window leaves the whole answer unknown.
    expect(await learn([scoped(modelId, Date.now() + hour)], { limitReached: true })).toEqual([]);
    // A window that says nothing about its reset leaves the whole answer unknown.
    expect(
      await learn([
        scoped(modelId, null),
        { label: "5h", resetsAt: iso(Date.now() + hour), usedPercent: 100 },
      ]),
    ).toEqual([]);
    const weekly = Date.now() + 3 * hour;
    expect(
      await learn([
        { label: "5h", resetsAt: iso(Date.now() + hour), usedPercent: 100 },
        scoped(modelId, weekly),
        scoped(other.modelId, Date.now() + 9 * hour),
      ]),
    ).toEqual([task.thread.id]);
    expect(await task.read()).toMatchObject({
      status: "failed",
      usageLimitResetAt: new Date(weekly + usageResetGraceMs),
    });
    // Known now, so a later reading changes nothing.
    expect(
      await learn([{ label: "weekly", resetsAt: iso(Date.now() + 5 * hour), usedPercent: 100 }]),
    ).toEqual([]);
  });
});

describeStore(
  "the update that adds usage-limit recovery",
  (it) => {
    it("adds its columns and index, and retires the questions it replaces", async ({
      storeFixture: { database },
    }) => {
      const home = await seedPrivatePublisher(database);
      const ask = async (authReason: string) => {
        const id = createId("request");
        await sql`insert into requests (id, kind, mode, status, originating_thread_id,
            originating_run_id, call_id, requested_by, required_actor, presentation, payload,
            settlement)
          values (${id}, 'person.question', 'durable', 'pending', ${home.threadId}, ${home.runId},
            ${`home-auth:${authReason}`}, ${home.userId}, 'owner', '{}'::jsonb, '{}'::jsonb,
            ${JSON.stringify({ subjectKind: "home-auth", authReason })}::jsonb)`.execute(database);
        return id;
      };
      const limited = await ask("usage-limit");
      const signedOut = await ask("signed-out");
      await sql`insert into personal_attention (id, kind, request_id, thread_id, sort_at)
        values (${`request:${limited}`}, 'request', ${limited}, ${home.threadId}, now()),
               (${`request:${signedOut}`}, 'request', ${signedOut}, ${home.threadId}, now())`.execute(
        database,
      );
      await sql`update threads set pending_request_count = 2 where id = ${home.threadId}`.execute(
        database,
      );
      const beforeSync = await database
        .selectFrom("clientSyncState")
        .select(["epoch"])
        .executeTakeFirstOrThrow();
      await sql`update client_sync_state set pending_request_count = 2, needs_you_count = 2`.execute(
        database,
      );

      expect((await migrateToLatest(database)).results).toEqual([
        { migrationName: usageLimitRecoveryMigrationName, direction: "Up", status: "Success" },
      ]);

      expect(
        await database
          .selectFrom("requests")
          .select(["id", "status", "response"])
          .orderBy("status")
          .execute(),
      ).toEqual([
        {
          id: limited,
          status: "declined",
          response: { kind: "external", value: { decision: "declined" } },
        },
        { id: signedOut, status: "pending", response: null },
      ]);
      expect(await database.selectFrom("personalAttention").select("id").execute()).toEqual([
        { id: `request:${signedOut}` },
      ]);
      const afterSync = await database
        .selectFrom("clientSyncState")
        .select(["pendingRequestCount", "needsYouCount", "epoch"])
        .executeTakeFirstOrThrow();
      expect(afterSync).toMatchObject({ pendingRequestCount: 1, needsYouCount: 1 });
      expect(afterSync.epoch).not.toBe(beforeSync.epoch);
      expect(
        await database
          .selectFrom("threads")
          .select([
            "pendingRequestCount",
            "usageLimitResetAt",
            "failureProviderCode",
            "limitRecovery",
          ])
          .where("id", "=", home.threadId)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        pendingRequestCount: 1,
        usageLimitResetAt: null,
        failureProviderCode: null,
        limitRecovery: null,
      });
      expect((await listLimitRecoveryCandidates(database)).policy).toEqual({ autoResume: false });

      const { rows } = await sql<{ definition: string }>`
        select indexdef as definition from pg_indexes
        where indexname = 'threads_usage_limit_recovery_idx'`.execute(database);
      expect(rows[0]?.definition).toContain(
        "(environment_id, harness_instance_id, usage_limit_reset_at)",
      );
      // Among many tasks, the index answers both reads of limited ones: only those rows are in it.
      // Read on a copy, for an index made beside row updates waits out older snapshots.
      const plan = await database.transaction().execute(async (tx) => {
        await sql`create temp table many_threads (like threads including indexes) on commit drop`.execute(
          tx,
        );
        await sql`
          insert into many_threads
          select (jsonb_populate_record(
            model,
            jsonb_build_object(
              'id', 'thr_' || gen_random_uuid(), 'status', 'idle', 'failure_code', null,
              'done_at', null, 'removed_at', null
            )
          )).*
          from threads model cross join generate_series(1, 2000)
          where model.id = ${home.threadId}`.execute(tx);
        await sql`analyze many_threads`.execute(tx);
        return sql<{ "QUERY PLAN": string }>`explain select id from many_threads
          where removed_at is null and done_at is null and status = 'failed'
            and failure_code = 'harness_usage_limit' and usage_limit_reset_at is not null`.execute(
          tx,
        );
      });
      expect(plan.rows[0]?.["QUERY PLAN"]).toMatch(/^Index .*usage_limit/u);
    });
  },
  (database) => initializePluginHistory(database, usageLimitRecoveryMigrationName),
);
