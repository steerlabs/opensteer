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
import { initializePluginHistory, resultsThrough } from "./migration-replay.test-support.js";
import {
  interruptedRunsNotNewsMigrationName,
  builtinPluginToolsMigrationName,
  builtinToolsContractMigrationName,
  devicePermissionRequestsMigrationName,
  mainComputerStatusFeedMigrationName,
  restorePauseMigrationName,
  runStartProofMigrationName,
  migrateToLatest,
  pluginInstallationsMigrationName,
  taskGroupPinsMigrationName,
  usageLimitRecoveryMigrationName,
} from "./migrations.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { threadPathLinks } from "./store-primitives.js";
import { AutomationFailureStore } from "./automation-failure-store.js";
import { stopTask, taskStopScope } from "./task-stop.js";
import { TriggerStore } from "./trigger-store.js";
import {
  describeStore,
  pendingEvent,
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
  endUsageLimitsAtSignIn,
  listLimitRecoveryCandidates,
  repairUsageLimitReset,
} from "./usage-limit-recovery-store.js";

const hour = 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A task, and Runs on it that meet their account's usage limit. */
async function limitedTask(fixture: StoreFixture, name = "usage-limit", ownTask = false) {
  const { database, store, createRunFixture, enqueueHumanTrigger } = fixture;
  const { thread: base, userId, environmentId, harnessInstance } = await createRunFixture(name);
  // An automation's own task: under the task that made it, woken by the automation.
  const monitor = ownTask
    ? (
        await new TriggerStore(database).create({
          actorThreadId: null,
          anchorThreadId: base.id,
          createdBy: userId,
          idempotencyKey: `${name}-monitor`,
          name: "Customer mail",
          ownTask: true,
          script: { interpreter: null, text: "console.log('ok')" },
          source: {
            kind: "schedule",
            schedule: { kind: "cron", expression: "*/30 * * * *", timezone: "UTC" },
          },
        })
      ).trigger
    : null;
  const thread = monitor ? { ...base, id: monitor.anchorThreadId } : base;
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
    monitor,
    parentThreadId: base.id,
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
  options: {
    readonly name?: string;
    readonly held?: readonly string[];
    readonly ownTask?: boolean;
  } = {},
) {
  const task = await limitedTask(fixture, options.name, options.ownTask);
  const { run } = await task.send("Build it");
  const startedAt = new Date(Date.now() - hour);
  await task.database
    .updateTable("runs")
    .set({ createdAt: startedAt })
    .where("id", "=", run.id)
    .execute();
  const held = [];
  for (const text of options.held ?? []) held.push((await task.queue(text)).message.id);
  const resetAt = iso(resetMs);
  await task.fail(run.id, {
    endedAt: startedAt.getTime(),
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

/** The person's Stop on the task. */
const stop = async (task: Awaited<ReturnType<typeof stoppedTask>>, key = "stop") => {
  const input = {
    type: "thread.stop",
    threadId: task.thread.id,
    idempotencyKey: `${key}-${task.thread.id}`,
    requestedBy: task.userId,
    subject: { kind: "person" },
    authoritySource: { kind: "user-session", userId: task.userId },
  } as const;
  const { threadIds } = await taskStopScope(task.database, input);
  return stopTask(task.database, threadPathLinks, input, new Set(threadIds));
};

/** Moves the reset into the past, as time would. */
async function passReset(task: Awaited<ReturnType<typeof stoppedTask>>) {
  const resetAt = iso(Date.now() - 60_000);
  await sql`update threads set usage_limit_reset_at = ${resetAt},
      limit_recovery = jsonb_set(limit_recovery, '{resetAt}', to_jsonb(${resetAt}::text))
    where id = ${task.thread.id}`.execute(task.database);
  return resetAt;
}

describeStore("a Run that fails on a usage limit", (it) => {
  it.for([
    "agent",
    "standing agent",
    "person",
    "Stop",
    "future reset",
    "opted out",
    "report",
  ] as const)(
    "takes a fresh message after a limit only when free to go on (%s)",
    async (state, { storeFixture: f }) => {
      const task = await stoppedTask(
        f,
        Date.now() + (state === "future reset" || state === "opted out" ? hour : -2 * hour),
        {
          held: ["Then test it"],
          ownTask: state === "standing agent",
        },
      );
      if (state === "Stop") await stop(task);
      if (state === "opted out") {
        await task.set(false, "decline");
        await passReset(task);
      }
      const peer = await f.startRunFixture("team");
      const send = () =>
        f.store.enqueueThreadInput({
          threadId: task.thread.id,
          requestedBy: task.userId,
          source: state === "person" ? { kind: "human" } : { kind: "agent", runId: peer.run.id },
          policy: state === "report" ? "report" : "queue",
          content: [{ type: "text", text: "Here are the results" }],
          idempotencyKey: "new-results",
        });
      await send();
      await send();
      const wakes = state === "agent" || state === "standing agent" || state === "person";
      expect(await task.runs()).toMatchObject([
        { status: "failed", id: task.run.id },
        ...(wakes ? [{ status: "queued", seedInputId: task.held[0] }] : []),
      ]);
    },
  );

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

  it("continues on another account, and keeps a same-account model switch stopped", async ({
    storeFixture,
  }) => {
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
      target: Awaited<ReturnType<typeof stoppedTask>>,
      harnessInstanceId: Thread["harnessInstanceId"],
      key: string,
      modelSelection = testModelSelection,
    ) => {
      return target.store.updateThreadExecutionSelection({
        threadId: target.thread.id,
        requestedBy: target.userId,
        harnessInstanceId,
        continuationIdentity: testContinuationIdentity,
        modelSelection,
        idempotencyKey: key,
      });
    };

    // Another model on the limited account gives up an active schedule, keeps calling it off,
    // and stays stopped on the limit.
    const model = (modelId: string) =>
      ModelSelectionSchema.parse({ ...testModelSelection, modelId });
    expect(
      (await move(task, task.harnessInstance.id, "model-1", model("other"))).thread,
    ).toMatchObject({
      status: "failed",
      usageLimitResetAt: task.resetAt,
      limitRecovery: null,
    });
    await task.set(false, "call-off");
    expect(
      (await move(task, task.harnessInstance.id, "model-2", model("third"))).thread,
    ).toMatchObject({
      status: "failed",
      limitRecovery: { autoResume: false },
    });

    // Switching to another account clears the limit and immediately continues the task once.
    const switched = await move(task, other.id, "switch");
    expect(switched.wasDuplicate).toBe(false);
    expect(switched.thread).toMatchObject({
      harnessInstanceId: other.id,
      status: "running",
      usageLimitResetAt: null,
      failureProviderCode: null,
      limitRecovery: null,
    });
    expect((await listLimitRecoveryCandidates(task.database)).candidates).toEqual([]);
    expect((await task.runs()).map(({ status }) => status)).toEqual(["failed", "queued"]);
    expect(await task.continuations()).toMatchObject([
      { kind: "continuation", author: { kind: "platform", cause: usageLimitContinuationCause } },
    ]);
    await expect(task.set(true, "arm-old-account")).rejects.toMatchObject({ code: "conflict" });
    // Replaying the same switch command returns the current task without starting a second Run.
    expect(await move(task, other.id, "switch")).toMatchObject({
      wasDuplicate: true,
      thread: { harnessInstanceId: other.id, status: "running" },
    });
    expect(await task.runs()).toHaveLength(2);

    // Switching accounts when held messages are waiting unpauses and runs them on the new account.
    const withHeld = await stoppedTask(storeFixture, Date.now() + hour, {
      name: "switch-held",
      held: ["Ship the follow-up"],
    });
    expect((await withHeld.read()).inputQueuePaused).toBe(true);
    expect((await move(withHeld, other.id, "switch-held")).thread).toMatchObject({
      harnessInstanceId: other.id,
      status: "running",
      inputQueuePaused: false,
      usageLimitResetAt: null,
      limitRecovery: null,
    });
    expect(await withHeld.runs()).toMatchObject([
      { status: "failed" },
      { status: "queued", seedInputId: withHeld.held[0] },
    ]);
    expect(await withHeld.continuations()).toEqual([]);

    // A Done task does not auto-resume on an account switch; moving back restores its limit fact.
    const finished = await stoppedTask(storeFixture, Date.now() + hour, { name: "switch-done" });
    await finished.set(true, "arm-done");
    await finished.store.setThreadDone({
      done: true,
      threadId: finished.thread.id,
      requestedBy: finished.userId,
      idempotencyKey: "mark-done",
    });
    expect((await move(finished, other.id, "switch-while-done")).thread).toMatchObject({
      harnessInstanceId: other.id,
      status: "failed",
      usageLimitResetAt: null,
      limitRecovery: null,
    });
    expect(
      (await move(finished, finished.harnessInstance.id, "switch-back-done")).thread,
    ).toMatchObject({
      status: "failed",
      usageLimitResetAt: finished.resetAt,
      limitRecovery: null,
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

describeStore("a wake that fails in an automation's own task", (it) => {
  it("tells the task above once, until a wake works again", async ({ storeFixture }) => {
    const area = await limitedTask(storeFixture, "failing-area", true);
    const notices = new AutomationFailureStore(area.database);
    /** A Run its automation woke, ended with `failure`, or well without one. */
    const wake = async (failure?: Partial<RunFailure>, author: "human" | "trigger" = "trigger") => {
      const { run, message } = await area.send("Look at the mail");
      if (author === "trigger")
        await sql`update messages set author = ${JSON.stringify({
          kind: "trigger",
          displayName: "Customer mail",
          occurrenceId: createId("triggerOccurrence"),
          source: "schedule",
          triggerId: area.monitor!.id,
        })}::jsonb where id = ${message.id}`.execute(area.database);
      if (failure) await area.fail(run.id, { failure });
      else
        await commitPersonalMutation(area.database, (tx) =>
          finalizeRunTransaction(tx, {
            runId: run.id,
            status: "completed",
            source: "runner",
            links: threadPathLinks,
            queuedInputCancellation: "seed-input",
            completedAt: new Date(),
          }),
        );
      const due = await notices.listDue();
      for (const { id } of due) await notices.settle({ id, reason: null });
      return due;
    };
    const crash = {
      code: "execution_out_of_memory",
      message: "This Run ran out of memory and was stopped.",
    };
    expect(await wake(crash)).toEqual([
      expect.objectContaining({
        anchorThreadId: area.thread.id,
        destinationThreadId: area.parentThreadId,
        detail: expect.stringContaining("ran out of memory"),
        reason: "started-failing",
        triggerId: area.monitor!.id,
      }),
    ]);
    // Every half hour the same news would be noise.
    expect(await wake(crash)).toEqual([]);
    expect(await wake()).toEqual([]);
    expect(await wake(crash)).toHaveLength(1);
    expect(await wake()).toEqual([]);
    // A limit with a known reset ends by itself, and the person already hears of their own Runs.
    expect(await wake({ usageLimitResetAt: iso(Date.now() + hour) })).toEqual([]);
    expect(await wake()).toEqual([]);
    expect(await wake(crash, "human")).toEqual([]);
    // Neither of those told anyone, so the crash that follows them still does.
    expect(await wake(crash)).toHaveLength(1);
    expect(await wake(crash)).toEqual([]);
    expect(await wake()).toEqual([]);
    expect(await wake({ usageLimitResetAt: iso(Date.now() + hour) })).toEqual([]);
    expect(await wake(crash)).toHaveLength(1);
    expect(await wake()).toEqual([]);
    // A weekly limit ends by itself too, but only after days without the work.
    expect(await wake({ usageLimitResetAt: iso(Date.now() + 102 * hour) })).toHaveLength(1);
    expect(await wake({ usageLimitResetAt: iso(Date.now() + 101 * hour) })).toEqual([]);
    expect(await wake()).toEqual([]);
    // The person is asked to sign in, and the task above may be on the same account.
    expect(await wake({ code: "harness_error", message: "Account is not logged in" })).toEqual([]);
    expect(await wake(crash)).toHaveLength(1);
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
        latestRunDispatchedAt: expect.any(Date),
        usageLimitResetAt: new Date(task.resetAt),
        limitRecovery: null,
        parentThreadId: null,
        wakesItself: false,
      },
    ]);
    const arm = (resetAt = task.resetAt) =>
      autoArmUsageLimitRecovery(task.database, {
        threadId: task.thread.id,
        runId: task.run.id,
        resetAt,
      });
    // Standing preference defaults to off: auto-arming refuses until turned on.
    expect(await arm()).toBe(false);
    await storeFixture.store.notificationState.setUsageLimitRecoveryPolicy({
      userId: task.userId,
      policy: { autoResume: true },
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

  it("lets an automation's own task go on at the reset, whatever the standing choice", async ({
    storeFixture,
  }) => {
    // The automation is the go-ahead: it would have woken the task again anyway, but for the hold
    // the limit put on what waited behind the Run.
    const area = await stoppedTask(storeFixture, Date.now() + hour, {
      held: ["The next mail"],
      ownTask: true,
    });
    expect(await area.read()).toMatchObject({ inputQueuePaused: true, limitRecovery: null });
    const { candidates, policy } = await listLimitRecoveryCandidates(area.database);
    expect(policy).toEqual({ autoResume: false });
    expect(candidates).toEqual([
      expect.objectContaining({
        threadId: area.thread.id,
        parentThreadId: area.parentThreadId,
        wakesItself: true,
      }),
    ]);
    const target = { threadId: area.thread.id, runId: area.run.id };
    const arm = () =>
      autoArmUsageLimitRecovery(area.database, { ...target, resetAt: area.resetAt });
    expect(await arm()).toBe(true);
    // Turning the standing choice off is about the person's own tasks.
    expect(await autoDisarmUsageLimitRecovery(area.database, target)).toBe(false);
    const resetAt = await passReset(area);
    const admit = () =>
      admitUsageLimitResume(area.database, { ...target, requestedBy: area.userId, resetAt });
    expect(await admit()).toBe(true);
    expect(await area.read()).toMatchObject({ inputQueuePaused: false, limitRecovery: null });
    expect((await area.runs()).map(({ status }) => status)).toEqual(["failed", "queued"]);
  });

  it("leaves an automation's own task stopped when the person stopped it meanwhile", async ({
    storeFixture,
  }) => {
    const area = await stoppedTask(storeFixture, Date.now() + hour, {
      held: ["The next mail"],
      ownTask: true,
    });
    const target = { threadId: area.thread.id, runId: area.run.id };
    const arm = () =>
      autoArmUsageLimitRecovery(area.database, { ...target, resetAt: area.resetAt });
    expect(await arm()).toBe(true);
    // The limit already holds its queue. The person's Stop makes that hold theirs.
    await stop(area);
    const resetAt = await passReset(area);
    expect(
      await admitUsageLimitResume(area.database, {
        ...target,
        requestedBy: area.userId,
        resetAt,
      }),
    ).toBe(false);
    expect(await area.read()).toMatchObject({
      inputQueuePaused: true,
      inputQueuePausedBy: area.userId,
      limitRecovery: null,
    });
    expect(await arm()).toBe(false);
    // Asking for the reset themselves is their go-ahead.
    await area.set(true, "resume-at-reset", { resetAt });
    expect((await area.runs()).map(({ status }) => status)).toEqual(["failed", "queued"]);
  });

  it("holds the person's Stop on a task of their own under the standing choice too", async ({
    storeFixture,
  }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour);
    await storeFixture.store.notificationState.setUsageLimitRecoveryPolicy({
      userId: task.userId,
      policy: { autoResume: true },
    });
    const target = { threadId: task.thread.id, runId: task.run.id };
    expect(
      await autoArmUsageLimitRecovery(task.database, { ...target, resetAt: task.resetAt }),
    ).toBe(true);
    await stop(task);
    const resetAt = await passReset(task);
    expect(
      await admitUsageLimitResume(task.database, { ...target, requestedBy: task.userId, resetAt }),
    ).toBe(false);
    expect((await task.runs()).map(({ status }) => status)).toEqual(["failed"]);
  });

  it("lets a later Stop call off the person's own schedule, and a later schedule count again", async ({
    storeFixture,
  }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour, { held: ["Then test it"] });
    await task.set(true, "resume-at-reset");
    await stop(task);
    expect(await task.read()).toMatchObject({
      inputQueuePaused: true,
      inputQueuePausedBy: task.userId,
      limitRecovery: null,
    });
    // Asked for again after the Stop, it stands; the next Stop is the later word once more.
    await task.set(true, "resume-after-stop");
    expect((await task.read()).limitRecovery).toMatchObject({ autoResume: true });
    await stop(task, "stop-again");
    expect((await task.read()).limitRecovery).toBeNull();
    expect(await task.admit()).toBe(false);
    expect((await task.runs()).map(({ status }) => status)).toEqual(["failed"]);
  });

  it("tells whoever handed work out when a Stop calls off its schedule", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture, store } = storeFixture;
    const parent = await startRunFixture("stopped-schedule-parent");
    await store.notificationState.setUsageLimitRecoveryPolicy({
      userId: parent.userId,
      policy: { autoResume: true },
    });
    const child = await store.delegateThread({
      accessMode: "full-access",
      createdBy: parent.userId,
      environmentId: parent.environmentId,
      harnessInstanceId: parent.harnessInstance.id,
      idempotencyKey: "stopped-schedule-child",
      modelSelection: testModelSelection,
      origin: {
        kind: "run",
        parentRunId: parent.run.id,
        parentThreadId: parent.thread.id,
      },
      task: [{ type: "text", text: "Build it" }],
      title: "Build it",
      topLevel: true,
    });
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", child.run.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({ state: "delivered", runId: child.run.id })
      .where("threadId", "=", child.thread.id)
      .execute();
    await commitPersonalMutation(database, (tx) =>
      finalizeRunTransaction(tx, {
        runId: child.run.id,
        status: "failed",
        source: "host",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(),
        failure: {
          code: harnessUsageLimitFailureCode,
          message: "The usage limit has been reached",
          retryable: false,
          status: "failed",
          usageLimitResetAt: iso(Date.now() + hour),
        },
      }),
    );
    const read = () =>
      database
        .selectFrom("delegations")
        .innerJoin("threads", "threads.id", "delegations.childThreadId")
        .select(["delegations.status", "delegations.resultText", "threads.limitRecovery"])
        .where("delegations.id", "=", child.assignment.id)
        .executeTakeFirstOrThrow();
    // It goes on by itself at the reset, so its parent has heard nothing yet.
    expect(await read()).toMatchObject({ status: "open", limitRecovery: { autoResume: true } });
    await stop({ ...parent, database, thread: child.thread } as never);
    expect(await read()).toEqual({
      status: "cancelled",
      resultText: "The task was stopped.",
      limitRecovery: null,
    });
  });

  it("leaves an automation's own task stopped once the automation is paused", async ({
    storeFixture,
  }) => {
    const area = await stoppedTask(storeFixture, Date.now() + hour, {
      held: ["The next mail"],
      ownTask: true,
    });
    const target = { threadId: area.thread.id, runId: area.run.id };
    const arm = () =>
      autoArmUsageLimitRecovery(area.database, { ...target, resetAt: area.resetAt });
    expect(await arm()).toBe(true);
    await new TriggerStore(area.database).setStatus({
      actorThreadId: null,
      ownerId: area.userId,
      status: "paused",
      triggerId: area.monitor!.id,
    });
    const resetAt = await passReset(area);
    expect(
      await admitUsageLimitResume(area.database, {
        ...target,
        requestedBy: area.userId,
        resetAt,
      }),
    ).toBe(false);
    expect(await area.read()).toMatchObject({ inputQueuePaused: true, limitRecovery: null });
    expect(await arm()).toBe(false);
    // Switched on again, the recovery looks once more: the reset it missed lets the task go on.
    storeFixture.reactions.length = 0;
    await new TriggerStore(area.database).setStatus({
      actorThreadId: null,
      ownerId: area.userId,
      status: "active",
      triggerId: area.monitor!.id,
    });
    expect(storeFixture.reactions).toContainEqual({ type: "usageLimitRecoveryChanged" });
    const missed = { ...target, resetAt: await passReset(area) };
    expect(await autoArmUsageLimitRecovery(area.database, missed)).toBe(true);
    expect(
      await admitUsageLimitResume(area.database, { ...missed, requestedBy: area.userId }),
    ).toBe(true);
    expect(await area.read()).toMatchObject({ inputQueuePaused: false, limitRecovery: null });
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
    await sql`insert into main_computer (singleton_key, restore_id, paused_at, updated_at)
      values ('primary', gen_random_uuid(), now(), now())`.execute(task.database);
    expect(await admit()).toBe(false);
    expect((await task.runs()).map(({ status }) => status)).toEqual(["failed"]);
    await sql`delete from main_computer`.execute(task.database);
    expect((await Promise.all([admit(), admit()])).filter(Boolean)).toHaveLength(1);
    expect((await task.runs()).map(({ status }) => status)).toEqual(["failed", "queued"]);
    expect(await task.read()).toMatchObject({ status: "running", limitRecovery: null });
    expect(await task.continuations()).toHaveLength(1);
  });

  it("refuses an auto-armed resume once the standing preference is turned off, keeping manual ones", async ({
    storeFixture,
  }) => {
    const autoTask = await stoppedTask(storeFixture, Date.now() + hour, { name: "auto-off" });
    const manualTask = await stoppedTask(storeFixture, Date.now() + hour, { name: "manual-stays" });
    await storeFixture.store.notificationState.setUsageLimitRecoveryPolicy({
      userId: autoTask.userId,
      policy: { autoResume: true },
    });
    expect(
      await autoArmUsageLimitRecovery(autoTask.database, {
        threadId: autoTask.thread.id,
        runId: autoTask.run.id,
        resetAt: autoTask.resetAt,
      }),
    ).toBe(true);
    await manualTask.set(true, "manual-arm");

    const autoResetAt = await passReset(autoTask);
    const manualResetAt = await passReset(manualTask);
    // Turning automatic recovery off after listing candidates must stop the overdue auto resume.
    await storeFixture.store.notificationState.setUsageLimitRecoveryPolicy({
      userId: autoTask.userId,
      policy: { autoResume: false },
    });
    expect(
      await admitUsageLimitResume(autoTask.database, {
        threadId: autoTask.thread.id,
        requestedBy: autoTask.userId,
        runId: autoTask.run.id,
        resetAt: autoResetAt,
      }),
    ).toBe(false);
    expect(await autoTask.read()).toMatchObject({ status: "failed", limitRecovery: null });
    expect(await autoTask.continuations()).toEqual([]);

    // The person's own schedule still goes on regardless of the standing setting.
    expect(
      await admitUsageLimitResume(manualTask.database, {
        threadId: manualTask.thread.id,
        requestedBy: manualTask.userId,
        runId: manualTask.run.id,
        resetAt: manualResetAt,
      }),
    ).toBe(true);
    expect(await manualTask.read()).toMatchObject({ status: "running", limitRecovery: null });
  });

  it("recovers a late-delivered failure whose reset passed between dispatch and receipt", async ({
    storeFixture,
  }) => {
    const task = await limitedTask(storeFixture, "late-failure");
    const { run } = await task.send("Build it");
    const dispatchedAt = new Date(Date.now() - 2 * hour);
    const resetAt = iso(Date.now() - hour);
    const receivedAt = Date.now() - 5 * 60_000;
    await task.database
      .updateTable("runs")
      .set({ createdAt: dispatchedAt })
      .where("id", "=", run.id)
      .execute();
    await task.fail(run.id, {
      endedAt: receivedAt,
      failure: { usageLimitResetAt: resetAt, providerCode: CHATGPT_USAGE_LIMIT_CODE },
    });
    const { candidates } = await listLimitRecoveryCandidates(task.database);
    expect(candidates).toMatchObject([
      {
        threadId: task.thread.id,
        latestRunId: run.id,
        latestRunDispatchedAt: dispatchedAt,
        usageLimitResetAt: new Date(resetAt),
      },
    ]);
    // Manual Resume now succeeds even though completedAt > resetAt.
    const resumed = await task.store.setThreadLimitRecovery({
      threadId: task.thread.id,
      requestedBy: task.userId,
      runId: run.id,
      resetAt,
      autoResume: true,
      idempotencyKey: "resume-late-failure",
    });
    expect(resumed).toMatchObject({
      resumedImmediately: true,
      thread: { status: "running", limitRecovery: null },
    });
  });

  it("clears the schedule on Done and wakes recovery when a limited task is reopened", async ({
    storeFixture,
  }) => {
    const task = await stoppedTask(storeFixture, Date.now() + hour, { name: "done-reopen" });
    await task.set(true, "arm-before-done");
    storeFixture.reactions.length = 0;
    await task.store.setThreadDone({
      done: true,
      threadId: task.thread.id,
      requestedBy: task.userId,
      idempotencyKey: "done-limited",
    });
    expect(await task.read()).toMatchObject({ limitRecovery: null });
    expect((await listLimitRecoveryCandidates(task.database)).candidates).toEqual([]);
    expect(storeFixture.reactions.some((r) => r.type === "usageLimitRecoveryChanged")).toBe(true);

    storeFixture.reactions.length = 0;
    await task.store.setThreadDone({
      done: false,
      threadId: task.thread.id,
      requestedBy: task.userId,
      idempotencyKey: "reopen-limited",
    });
    expect(storeFixture.reactions.some((r) => r.type === "usageLimitRecoveryChanged")).toBe(true);
    expect((await listLimitRecoveryCandidates(task.database)).candidates).toMatchObject([
      { threadId: task.thread.id, limitRecovery: null },
    ]);
  });

  it("signals exhausted catalog usage on harnessCatalogRecorded only when a window is spent", async ({
    storeFixture,
  }) => {
    const task = await limitedTask(storeFixture, "catalog-reaction");
    storeFixture.reactions.length = 0;
    const ready = testReadyHarnessCatalog(task.harnessInstance.id);
    await task.store.recordHarnessCatalogs({
      environmentId: task.environmentId,
      catalogs: [ready],
      expectedRevisions: new Map([[task.harnessInstance.id, task.harnessInstance.runtimeRevision]]),
    });
    expect(storeFixture.reactions).toContainEqual(
      expect.objectContaining({
        type: "harnessCatalogRecorded",
        environmentId: task.environmentId,
        harnessInstanceId: task.harnessInstance.id,
      }),
    );
    expect(
      storeFixture.reactions.find(
        (r) => r.type === "harnessCatalogRecorded" && "exhaustedUsage" in r,
      ),
    ).toBeUndefined();

    storeFixture.reactions.length = 0;
    const usage: HarnessObservedUsage = {
      limitReached: true,
      observedAt: iso(Date.now()),
      windows: [{ label: "5h", resetsAt: iso(Date.now() + hour), usedPercent: 100 }],
    };
    const exhaustedCatalog = {
      ...ready,
      connections: [
        {
          connectionSlot: "primary" as const,
          label: "Primary",
          status: "connected" as const,
          usage,
        },
      ],
    };
    await task.store.recordHarnessCatalogs({
      environmentId: task.environmentId,
      catalogs: [exhaustedCatalog],
      expectedRevisions: new Map([[task.harnessInstance.id, task.harnessInstance.runtimeRevision]]),
    });
    expect(storeFixture.reactions).toContainEqual(
      expect.objectContaining({
        type: "harnessCatalogRecorded",
        environmentId: task.environmentId,
        harnessInstanceId: task.harnessInstance.id,
        exhaustedUsage: usage,
      }),
    );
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
    // The task still names its model by a name the catalog now gives another id.
    const renamed = "renamed-model" as typeof modelId;
    const ready = testReadyHarnessCatalog(task.harnessInstance.id);
    await task.store.recordHarnessCatalogs({
      environmentId: task.environmentId,
      catalogs: [
        {
          ...ready,
          models: [{ ...ready.models[0]!, providerId, modelId: renamed, aliases: [modelId] }],
        },
      ],
      expectedRevisions: new Map([[task.harnessInstance.id, task.harnessInstance.runtimeRevision]]),
    });
    const weekly = Date.now() + 3 * hour;
    expect(
      await learn([
        { label: "5h", resetsAt: iso(Date.now() + hour), usedPercent: 100 },
        scoped(renamed, weekly),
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

describeStore("signing in to an account again", (it) => {
  it("ends the limit its former login met, and goes on only with what was to go on", async ({
    storeFixture,
  }) => {
    for (const choice of ["scheduled", "undecided", "called off"] as const) {
      const task = await stoppedTask(storeFixture, Date.now() + 74 * hour, {
        name: `sign-in-${choice.replace(" ", "-")}`,
        held: ["Then test it"],
      });
      if (choice !== "undecided") await task.set(choice === "scheduled", `choose-${choice}`);
      const before = Date.now();
      expect(await endUsageLimitsAtSignIn(task.database, task.harnessInstance.id)).toEqual([
        task.thread.id,
      ]);
      const { limitRecovery, status, usageLimitResetAt } = await task.read();
      expect(status).toBe("failed");
      expect(usageLimitResetAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(usageLimitResetAt!.getTime()).toBeLessThanOrEqual(Date.now());
      expect(limitRecovery?.autoResume ?? null).toBe(
        choice === "undecided" ? null : choice === "scheduled",
      );
      const resetAt = usageLimitResetAt!.toISOString();
      const { candidates } = await listLimitRecoveryCandidates(task.database);
      // After the Run began, or the scheduler would take the limit for one that had ended before it.
      const candidate = candidates.find(({ threadId }) => threadId === task.thread.id)!;
      expect(candidate.usageLimitResetAt > candidate.latestRunDispatchedAt).toBe(true);
      expect(
        await admitUsageLimitResume(task.database, {
          threadId: task.thread.id,
          requestedBy: task.userId,
          runId: task.run.id,
          resetAt,
        }),
      ).toBe(choice === "scheduled");
      if (choice !== "scheduled") await task.set(true, `resume-${choice}`, { resetAt });
      // What waited goes first, whoever let the task go on.
      expect((await task.runs()).at(-1)).toMatchObject({ seedInputId: task.held[0] });
    }
  });

  it("lets a limit nobody could date be resumed, and leaves other accounts' tasks alone", async ({
    storeFixture,
  }) => {
    const undated = await limitedTask(storeFixture, "undated");
    const { run } = await undated.send("Build it");
    await undated.fail(run.id, { endedAt: Date.now() - 60_000 });
    expect((await undated.read()).usageLimitResetAt).toBeNull();
    const elsewhere = await stoppedTask(storeFixture, Date.now() + hour, { name: "elsewhere" });
    expect(await endUsageLimitsAtSignIn(undated.database, undated.harnessInstance.id)).toEqual([
      undated.thread.id,
    ]);
    expect((await undated.read()).usageLimitResetAt).toBeInstanceOf(Date);
    expect((await elsewhere.read()).usageLimitResetAt?.toISOString()).toBe(elsewhere.resetAt);
    // Ended already: another sign-in changes nothing.
    expect(await endUsageLimitsAtSignIn(undated.database, undated.harnessInstance.id)).toEqual([]);
  });
});

describeStore("a reset dated by a computer whose clock is wrong", (it) => {
  /** A Run's usage limit as its Runner reports it, on a clock that is `skew` off the Host's. */
  const report = async (f: StoreFixture, name: string, skew: number, resetIn: number) => {
    const task = await f.startRunFixture(name);
    const emittedMs = Date.now() + skew;
    const { nextRunnerOrdinal: ordinal } = await f.database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", task.run.id)
      .executeTakeFirstOrThrow();
    const before = Date.now();
    await f.store.commitRunnerEvent({
      environmentId: task.environmentId,
      runnerId: task.runnerId,
      runnerBootId: task.runnerBootId,
      event: {
        ...pendingEvent({
          environmentId: task.environmentId,
          threadId: task.threadId,
          runId: task.run.id,
          bindingGeneration: task.bindingGeneration,
          ordinal,
          type: "run.failed",
          data: {
            code: harnessUsageLimitFailureCode,
            message: "Usage limit reached. Resets in 98h28m30s",
            retryable: true,
            status: "failed",
            usageLimitResetAt: iso(emittedMs + resetIn),
          },
        }),
        emittedAt: iso(emittedMs),
      },
    });
    const { candidates } = await listLimitRecoveryCandidates(f.database);
    const candidate = candidates.find(({ threadId }) => threadId === task.threadId)!;
    return { before, candidate, emittedMs, task };
  };

  it.for([-3 * hour, 3 * hour])(
    "takes a limit that ended as it was reported for ended now (clock off by %i ms)",
    async (skew, { storeFixture: f }) => {
      const { before, candidate, task } = await report(f, "ended", skew, -20);
      const resetMs = candidate.usageLimitResetAt.getTime();
      expect(resetMs).toBeGreaterThanOrEqual(before);
      expect(resetMs).toBeLessThanOrEqual(Date.now());
      expect(candidate.usageLimitResetAt > candidate.latestRunDispatchedAt).toBe(true);
      const { resumedImmediately } = await f.store.setThreadLimitRecovery({
        threadId: task.threadId,
        requestedBy: task.userId,
        runId: task.run.id,
        resetAt: iso(resetMs),
        autoResume: true,
        idempotencyKey: "resume",
      });
      expect(resumedImmediately).toBe(true);
    },
  );

  it("keeps the reset of a limit that goes on", async ({ storeFixture: f }) => {
    const { candidate, emittedMs } = await report(f, "goes-on", -3 * hour, 98 * hour);
    expect(candidate.usageLimitResetAt.getTime()).toBe(emittedMs + 98 * hour);
  });

  /** As a Host kept it that took the Runner's date as it came: before the Run was dispatched. */
  const keptBefore = async (f: StoreFixture, name: string) => {
    const task = await limitedTask(f, name);
    const { run } = await task.send("Build it");
    const resetAt = iso(Date.now() - 3 * hour);
    await task.fail(run.id, { failure: { usageLimitResetAt: resetAt } });
    return { ...task, resetAt, run };
  };
  const resumed = (
    f: StoreFixture,
    task: Awaited<ReturnType<typeof keptBefore>>,
    resetAt: string,
  ) =>
    f.store.setThreadLimitRecovery({
      threadId: task.thread.id,
      requestedBy: task.userId,
      runId: task.run.id,
      resetAt,
      autoResume: true,
      idempotencyKey: `resume-${resetAt}`,
    });

  it("repairs one that was kept, twice in a row", async ({ storeFixture: f }) => {
    const task = await keptBefore(f, "kept");
    await expect(resumed(f, task, task.resetAt)).rejects.toMatchObject({ code: "bad_request" });
    const repair = (runId: RunId) =>
      repairUsageLimitReset(f.database, { threadId: task.thread.id, runId });
    expect(await repair(task.run.id)).toBe(true);
    const [candidate] = (await listLimitRecoveryCandidates(f.database)).candidates;
    expect(candidate!.usageLimitResetAt > candidate!.latestRunDispatchedAt).toBe(true);
    expect(await repair(task.run.id)).toBe(false);
    const { resumedImmediately } = await resumed(f, task, iso(+candidate!.usageLimitResetAt));
    expect(resumedImmediately).toBe(true);
    for (const repaired of [true, false]) {
      const next = (await task.runs()).at(-1)!;
      await task.fail(next.id, { failure: { usageLimitResetAt: task.resetAt } });
      expect(await repair(next.id)).toBe(repaired);
      if (!repaired) break;
      const { usageLimitResetAt } = await task.read();
      await f.store.setThreadLimitRecovery({
        threadId: task.thread.id,
        requestedBy: task.userId,
        runId: next.id,
        resetAt: usageLimitResetAt!.toISOString(),
        autoResume: true,
        idempotencyKey: "resume-next",
      });
    }
    expect((await task.read()).usageLimitResetAt).toBeNull();
  });

  it("ends one that was kept at the next sign-in", async ({ storeFixture: f }) => {
    const task = await keptBefore(f, "kept-sign-in");
    const before = Date.now();
    expect(await endUsageLimitsAtSignIn(f.database, task.harnessInstance.id)).toEqual([
      task.thread.id,
    ]);
    expect((await task.read()).usageLimitResetAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(await endUsageLimitsAtSignIn(f.database, task.harnessInstance.id)).toEqual([]);
  });
});

describeStore("limits that have ended by the time they are reported", (it) => {
  /** Fails the task's last Run on a limit, and goes on as the scheduler does. */
  const goesOn = async (
    f: StoreFixture,
    task: Awaited<ReturnType<typeof limitedTask>>,
    usageLimitResetAt?: string,
  ) => {
    const { id: runId } = (await task.runs()).at(-1)!;
    const endedAt = Date.now();
    await task.fail(runId, {
      endedAt,
      failure: { usageLimitResetAt: usageLimitResetAt ?? iso(endedAt) },
    });
    return schedulerPass(f, task);
  };
  const schedulerPass = async (
    f: StoreFixture,
    task: Awaited<ReturnType<typeof limitedTask>>,
  ): Promise<boolean> => {
    const { candidates } = await listLimitRecoveryCandidates(f.database);
    const candidate = candidates.find(({ threadId }) => threadId === task.thread.id);
    if (!candidate) return false;
    const { latestRunId: runId, requestedBy, threadId } = candidate;
    if (candidate.usageLimitResetAt <= candidate.latestRunDispatchedAt)
      return (
        (await repairUsageLimitReset(f.database, { threadId, runId })) && schedulerPass(f, task)
      );
    const resetAt = candidate.usageLimitResetAt.toISOString();
    if (!candidate.limitRecovery)
      await autoArmUsageLimitRecovery(f.database, { threadId, runId, resetAt });
    return admitUsageLimitResume(f.database, { threadId, requestedBy, runId, resetAt });
  };
  const standingTask = async (f: StoreFixture, name: string) => {
    const task = await limitedTask(f, name);
    await f.store.notificationState.setUsageLimitRecoveryPolicy({
      userId: task.userId,
      policy: { autoResume: true },
    });
    await task.send("Build it");
    return task;
  };

  it.for(["sign-in", "message"] as const)(
    "are repeated at once twice in a row, and again after a %s",
    async (next, { storeFixture: f }) => {
      const task = await standingTask(f, `immediate-${next}`);
      expect(await goesOn(f, task)).toBe(true);
      // One dated before its Run counts the same.
      expect(await goesOn(f, task, iso(Date.now() - 3 * hour))).toBe(true);
      expect(await goesOn(f, task)).toBe(false);
      expect(await task.runs()).toHaveLength(3);
      expect(await task.read()).toMatchObject({ status: "failed", usageLimitResetAt: null });
      expect(await schedulerPass(f, task)).toBe(false);
      if (next === "sign-in") {
        await endUsageLimitsAtSignIn(f.database, task.harnessInstance.id);
        expect(await schedulerPass(f, task)).toBe(true);
      } else await task.send("Try again");
      expect(await task.runs()).toHaveLength(4);
      expect(await goesOn(f, task)).toBe(true);
      expect(await goesOn(f, task)).toBe(true);
      expect(await goesOn(f, task)).toBe(false);
      expect(await task.runs()).toHaveLength(6);
    },
  );

  it.for([
    ["a minute after it", 60_000],
    ["just under an hour after it", 29.5 * 60_000],
  ] as const)(
    "count the same when a reading names a reset that passed after the failure (%s)",
    async ([, step], { storeFixture: f }) => {
      const task = await standingTask(f, `immediate-reading-${step}`);
      /** Dispatched, failed, reset and told of it, one step apart; the next pass follows. */
      const fails = async (resetIn = -step) => {
        const { id } = (await task.runs()).at(-1)!;
        const now = Date.now();
        await f.database
          .updateTable("runs")
          .set({ createdAt: new Date(now - 3 * step) })
          .where("id", "=", id)
          .execute();
        await task.fail(id, { endedAt: now - 2 * step });
        await backfillUsageLimitResetAt(f.database, {
          environmentId: task.environmentId,
          harnessInstanceId: task.harnessInstance.id,
          usage: {
            limitReached: false,
            observedAt: iso(now + resetIn - 1),
            windows: [{ label: "5h", resetsAt: iso(now + resetIn), usedPercent: 100 }],
          },
        });
        return schedulerPass(f, task);
      };
      expect(await fails()).toBe(true);
      expect(await fails()).toBe(true);
      expect(await fails()).toBe(false);
      expect(await task.runs()).toHaveLength(3);
      expect((await task.read()).usageLimitResetAt).toBeNull();
      await endUsageLimitsAtSignIn(f.database, task.harnessInstance.id);
      expect(await schedulerPass(f, task)).toBe(true);
      expect(await fails()).toBe(true);
      expect(await fails()).toBe(true);
      // A reset still to come is waited for, however often the task went on at once.
      const before = Date.now();
      expect(await fails(hour)).toBe(false);
      const { usageLimitResetAt } = await task.read();
      expect(usageLimitResetAt!.getTime()).toBeGreaterThanOrEqual(
        before + hour + usageResetGraceMs,
      );
    },
  );

  it("wait for the rollover grace of a reset that a reading names within it", async ({
    storeFixture: f,
  }) => {
    const task = await standingTask(f, "reading-in-grace");
    const { id } = (await task.runs()).at(-1)!;
    const now = Date.now();
    await f.database
      .updateTable("runs")
      .set({ createdAt: new Date(now - 3_000) })
      .where("id", "=", id)
      .execute();
    await task.fail(id, { endedAt: now - 2_000 });
    await backfillUsageLimitResetAt(f.database, {
      environmentId: task.environmentId,
      harnessInstanceId: task.harnessInstance.id,
      usage: {
        limitReached: false,
        observedAt: iso(now - 1_500),
        windows: [{ label: "5h", resetsAt: iso(now - 1_000), usedPercent: 100 }],
      },
    });
    expect((await task.read()).usageLimitResetAt!.getTime()).toBe(now - 1_000 + usageResetGraceMs);
    expect(await schedulerPass(f, task)).toBe(false);
    expect(await task.runs()).toHaveLength(1);
  });

  it("keep the reset a reading names over an hour after the failure, and count what follows", async ({
    storeFixture: f,
  }) => {
    const task = await standingTask(f, "immediate-reading-older");
    const { id } = (await task.runs()).at(-1)!;
    const now = Date.now();
    const minute = 60_000;
    await f.database
      .updateTable("runs")
      .set({ createdAt: new Date(now - 62 * minute) })
      .where("id", "=", id)
      .execute();
    await task.fail(id, { endedAt: now - 61 * minute });
    await backfillUsageLimitResetAt(f.database, {
      environmentId: task.environmentId,
      harnessInstanceId: task.harnessInstance.id,
      usage: {
        limitReached: false,
        observedAt: iso(now - 2 * minute),
        windows: [{ label: "5h", resetsAt: iso(now - minute), usedPercent: 100 }],
      },
    });
    expect((await task.read()).usageLimitResetAt!.getTime()).toBe(now - minute + usageResetGraceMs);
    expect(await schedulerPass(f, task)).toBe(true);
    expect(await goesOn(f, task)).toBe(true);
    expect(await goesOn(f, task)).toBe(true);
    expect(await goesOn(f, task)).toBe(false);
    expect(await task.runs()).toHaveLength(4);
  });

  it("count anew after a Run that got on, and leave a later reset as it is", async ({
    storeFixture: f,
  }) => {
    const task = await standingTask(f, "immediate-anew");
    expect(await goesOn(f, task)).toBe(true);
    expect(await goesOn(f, task)).toBe(true);
    const { id: runId } = (await task.runs()).at(-1)!;
    await commitPersonalMutation(f.database, (tx) =>
      finalizeRunTransaction(tx, {
        runId,
        status: "completed",
        source: "runner",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(),
      }),
    );
    await task.send("Then test it");
    expect(await goesOn(f, task)).toBe(true);
    expect(await goesOn(f, task)).toBe(true);
    const resetAt = iso(Date.now() + hour);
    expect(await goesOn(f, task, resetAt)).toBe(false);
    expect((await task.read()).usageLimitResetAt?.toISOString()).toBe(resetAt);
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

      expect(
        resultsThrough(runStartProofMigrationName, (await migrateToLatest(database)).results),
      ).toEqual([
        { migrationName: usageLimitRecoveryMigrationName, direction: "Up", status: "Success" },
        { migrationName: taskGroupPinsMigrationName, direction: "Up", status: "Success" },
        {
          migrationName: interruptedRunsNotNewsMigrationName,
          direction: "Up",
          status: "Success",
        },
        { migrationName: builtinPluginToolsMigrationName, direction: "Up", status: "Success" },
        { migrationName: pluginInstallationsMigrationName, direction: "Up", status: "Success" },
        { migrationName: builtinToolsContractMigrationName, direction: "Up", status: "Success" },
        {
          migrationName: devicePermissionRequestsMigrationName,
          direction: "Up",
          status: "Success",
        },
        { migrationName: mainComputerStatusFeedMigrationName, direction: "Up", status: "Success" },
        { migrationName: restorePauseMigrationName, direction: "Up", status: "Success" },
        { migrationName: runStartProofMigrationName, direction: "Up", status: "Success" },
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
        .select(["pendingRequestCount", "epoch"])
        .executeTakeFirstOrThrow();
      expect(afterSync).toMatchObject({ pendingRequestCount: 1 });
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
