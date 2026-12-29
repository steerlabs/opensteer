import { CHATGPT_USAGE_LIMIT_CODE, harnessUsageLimitFailureCode } from "@opensteer/core";
import { expect } from "vitest";
import { commitPersonalMutation } from "./personal-mutation.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { jsonValue, threadPathLinks } from "./store-primitives.js";
import {
  describeStore,
  testModelSelection,
  testReadyHarnessCatalog,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { taskQuestionCause } from "./task-question-notices.js";
import { ensureQueuedRun } from "./thread-inbox.js";

const hour = 60 * 60_000;

/** A task at work on one account, beside a second one that is ready. */
async function taskWithTwoAccounts(fixture: StoreFixture, name: string) {
  const { database, store, createRunFixture, enqueueHumanTrigger } = fixture;
  const { thread, userId, environmentId, harnessInstance } = await createRunFixture(name);
  const other = await store.createHarnessInstance({
    config: {},
    driverKind: harnessInstance.driverKind,
    environmentId,
    name: "Second account",
    stateKind: "isolated",
  });
  await store.recordHarnessCatalogs({
    environmentId,
    catalogs: [testReadyHarnessCatalog(other.id)],
    expectedRevisions: new Map([[other.id, other.runtimeRevision]]),
  });
  const { run, message } = await enqueueHumanTrigger({
    threadId: thread.id,
    requestedBy: userId,
    content: [{ type: "text", text: "Build it" }],
    idempotencyKey: `${name}-initial`,
  });
  await database.updateTable("runs").set({ status: "running" }).where("id", "=", run.id).execute();
  await database
    .updateTable("threadInputs")
    .set({ state: "delivered", runId: run.id })
    .where("messageId", "=", message.id)
    .execute();
  return {
    first: harnessInstance.id,
    other: other.id,
    run,
    queue: async (text: string, account?: typeof other.id) =>
      (
        await store.enqueueThreadInput({
          threadId: thread.id,
          requestedBy: userId,
          source: { kind: "human" },
          policy: "queue",
          ...(account
            ? { execution: { harnessInstanceId: account, modelSelection: testModelSelection } }
            : {}),
          content: [{ type: "text", text }],
          idempotencyKey: `${name}-${text}`,
        })
      ).message.id,
    reachLimit: (usageLimitResetAt?: string) =>
      commitPersonalMutation(database, (tx) =>
        finalizeRunTransaction(tx, {
          runId: run.id,
          status: "failed",
          source: "host",
          links: threadPathLinks,
          queuedInputCancellation: "seed-input",
          completedAt: new Date(),
          failure: {
            code: harnessUsageLimitFailureCode,
            message: "You've hit your usage limit.",
            providerCode: CHATGPT_USAGE_LIMIT_CODE,
            retryable: false,
            status: "failed",
            ...(usageLimitResetAt ? { usageLimitResetAt } : {}),
          },
        }),
      ),
    read: () =>
      database
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", thread.id)
        .executeTakeFirstOrThrow(),
    runs: () =>
      database
        .selectFrom("runs")
        .select(["status", "harnessInstanceId"])
        .where("threadId", "=", thread.id)
        .orderBy("runOrdinal")
        .execute(),
    threadId: thread.id,
  };
}

describeStore("queued AI switch when a run hits a usage limit", (it) => {
  it("runs a queued switch to another account immediately, and still pauses if a later return hits the limit again", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { thread, userId, environmentId, harnessInstance } =
      await createRunFixture("queued-switch");
    const other = await store.createHarnessInstance({
      config: {},
      driverKind: harnessInstance.driverKind,
      environmentId,
      name: "Second account",
      stateKind: "isolated",
    });
    await store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(other.id)],
      expectedRevisions: new Map([[other.id, other.runtimeRevision]]),
    });

    const initial = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "Build the billing change" }],
      idempotencyKey: "queued-switch-initial",
    });
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", initial.run.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({ state: "delivered", runId: initial.run.id })
      .where("messageId", "=", initial.message.id)
      .execute();

    const switched = await store.enqueueThreadInput({
      threadId: thread.id,
      requestedBy: userId,
      source: { kind: "human" },
      policy: "queue",
      execution: { harnessInstanceId: other.id, modelSelection: testModelSelection },
      content: [{ type: "text", text: "Continue on the second account" }],
      idempotencyKey: "queued-switch-followup",
    });
    const backToExhausted = await store.enqueueThreadInput({
      threadId: thread.id,
      requestedBy: userId,
      source: { kind: "human" },
      policy: "queue",
      execution: { harnessInstanceId: harnessInstance.id, modelSelection: testModelSelection },
      content: [{ type: "text", text: "Return to the first account later" }],
      idempotencyKey: "queued-switch-back",
    });
    const trailingSame = await store.enqueueThreadInput({
      threadId: thread.id,
      requestedBy: userId,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text: "Follow up on the first account" }],
      idempotencyKey: "queued-switch-trailing",
    });

    const resetIso = new Date(Date.now() + 2 * hour).toISOString();
    const limitFailure = {
      code: harnessUsageLimitFailureCode,
      message: `You've hit your limit. Try again at ${resetIso}.`,
      providerCode: CHATGPT_USAGE_LIMIT_CODE,
      retryable: false,
      status: "failed" as const,
    };

    await commitPersonalMutation(database, (tx) =>
      finalizeRunTransaction(tx, {
        runId: initial.run.id,
        status: "failed",
        source: "host",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(),
        failure: limitFailure,
      }),
    );

    const afterFirst = await database
      .selectFrom("threads")
      .select(["inputQueuePaused", "status"])
      .where("id", "=", thread.id)
      .executeTakeFirstOrThrow();
    const runsAfterFirst = await database
      .selectFrom("runs")
      .select(["id", "status", "seedInputId", "harnessInstanceId"])
      .where("threadId", "=", thread.id)
      .orderBy("runOrdinal")
      .execute();

    expect(afterFirst).toMatchObject({
      inputQueuePaused: false,
      status: "running",
    });
    expect(runsAfterFirst).toMatchObject([
      {
        id: initial.run.id,
        status: "failed",
        harnessInstanceId: harnessInstance.id,
      },
      {
        status: "queued",
        seedInputId: switched.message.id,
        harnessInstanceId: other.id,
      },
    ]);

    // Once the switched run completes, the message returning to the first account runs next,
    // and if the first account refuses it with a usage limit, the trailing message is held.
    const secondRun = runsAfterFirst[1]!;
    await database
      .updateTable("threads")
      .set({ harnessInstanceId: other.id })
      .where("id", "=", thread.id)
      .execute();
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", secondRun.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({ state: "delivered", runId: secondRun.id })
      .where("messageId", "=", switched.message.id)
      .execute();

    await commitPersonalMutation(database, (tx) =>
      finalizeRunTransaction(tx, {
        runId: secondRun.id,
        status: "completed",
        source: "runner",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(),
      }),
    );

    const runsAfterSecond = await database
      .selectFrom("runs")
      .select(["id", "status", "seedInputId", "harnessInstanceId"])
      .where("threadId", "=", thread.id)
      .orderBy("runOrdinal")
      .execute();
    expect(runsAfterSecond).toMatchObject([
      { id: initial.run.id, status: "failed", harnessInstanceId: harnessInstance.id },
      { id: secondRun.id, status: "completed", harnessInstanceId: other.id },
      {
        status: "queued",
        seedInputId: backToExhausted.message.id,
        harnessInstanceId: harnessInstance.id,
      },
    ]);

    const thirdRun = runsAfterSecond[2]!;
    await database
      .updateTable("threads")
      .set({ harnessInstanceId: harnessInstance.id })
      .where("id", "=", thread.id)
      .execute();
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", thirdRun.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({ state: "delivered", runId: thirdRun.id })
      .where("messageId", "=", backToExhausted.message.id)
      .execute();

    await commitPersonalMutation(database, (tx) =>
      finalizeRunTransaction(tx, {
        runId: thirdRun.id,
        status: "failed",
        source: "host",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(),
        failure: limitFailure,
      }),
    );

    const afterThird = await database
      .selectFrom("threads")
      .select(["inputQueuePaused", "status"])
      .where("id", "=", thread.id)
      .executeTakeFirstOrThrow();
    const trailingRow = await database
      .selectFrom("threadInputs")
      .select("state")
      .where("messageId", "=", trailingSame.message.id)
      .executeTakeFirstOrThrow();
    expect(afterThird).toMatchObject({ inputQueuePaused: true, status: "failed" });
    expect(trailingRow.state).toBe("pending");
  });

  it("holds a waiting message for the exhausted account even when a later message switches accounts", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { thread, userId, environmentId, harnessInstance } =
      await createRunFixture("queued-same-first");
    const other = await store.createHarnessInstance({
      config: {},
      driverKind: harnessInstance.driverKind,
      environmentId,
      name: "Second account",
      stateKind: "isolated",
    });
    await store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(other.id)],
      expectedRevisions: new Map([[other.id, other.runtimeRevision]]),
    });

    const initial = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "First turn" }],
      idempotencyKey: "queued-same-first-initial",
    });
    await database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", initial.run.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({ state: "delivered", runId: initial.run.id })
      .where("messageId", "=", initial.message.id)
      .execute();

    await store.enqueueThreadInput({
      threadId: thread.id,
      requestedBy: userId,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text: "Stay on first account" }],
      idempotencyKey: "queued-same-first-same",
    });
    await store.enqueueThreadInput({
      threadId: thread.id,
      requestedBy: userId,
      source: { kind: "human" },
      policy: "queue",
      execution: { harnessInstanceId: other.id, modelSelection: testModelSelection },
      content: [{ type: "text", text: "Switch afterwards" }],
      idempotencyKey: "queued-same-first-other",
    });

    await commitPersonalMutation(database, (tx) =>
      finalizeRunTransaction(tx, {
        runId: initial.run.id,
        status: "failed",
        source: "host",
        links: threadPathLinks,
        queuedInputCancellation: "seed-input",
        completedAt: new Date(),
        failure: {
          code: harnessUsageLimitFailureCode,
          message: "You've hit your usage limit.",
          providerCode: CHATGPT_USAGE_LIMIT_CODE,
          retryable: false,
          status: "failed",
        },
      }),
    );

    const after = await database
      .selectFrom("threads")
      .select(["inputQueuePaused", "status"])
      .where("id", "=", thread.id)
      .executeTakeFirstOrThrow();
    const runs = await database
      .selectFrom("runs")
      .select(["id", "status"])
      .where("threadId", "=", thread.id)
      .execute();

    expect(after).toMatchObject({ inputQueuePaused: true, status: "failed" });
    expect(runs).toMatchObject([{ id: initial.run.id, status: "failed" }]);
  });

  it("holds the queue while the message for another account is being edited", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const task = await taskWithTwoAccounts(storeFixture, "queued-switch-edited");
    const edited = await task.queue("Go on with the second account", task.other);
    await task.queue("And then this");
    await database
      .updateTable("threadInputs")
      .set({
        editLeaseId: "lease-edited" as never,
        editLeaseSessionId: "session-edited" as never,
        editLeaseDeviceLabel: "Phone",
        editLeaseExpiresAt: new Date(Date.now() + hour),
      })
      .where("messageId", "=", edited)
      .execute();

    await task.reachLimit();
    expect(await task.read()).toMatchObject({ inputQueuePaused: true, status: "failed" });

    // The person takes the edited message back: the one behind it is for the exhausted account.
    await database
      .updateTable("threadInputs")
      .set({
        cancelReason: "withdrawn",
        state: "cancelled",
        editLeaseId: null,
        editLeaseSessionId: null,
        editLeaseDeviceLabel: null,
        editLeaseExpiresAt: null,
      })
      .where("messageId", "=", edited)
      .execute();
    const thread = await task.read();
    await commitPersonalMutation(database, (tx) => ensureQueuedRun(tx, thread));
    expect(await task.runs()).toEqual([{ status: "failed", harnessInstanceId: task.first }]);
  });

  it("starts nothing on the exhausted account when the message for another one can't run", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const task = await taskWithTwoAccounts(storeFixture, "queued-switch-void");
    const first = await task.queue("Go on with the second account", task.other);
    const second = await task.queue("And then this");
    // What it told of is settled by now, so it is taken out as its turn comes.
    await database
      .updateTable("threadInputs")
      .set({
        authoritySource: jsonValue({
          kind: "platform",
          cause: taskQuestionCause,
          referenceId: "gone",
        }),
      })
      .where("messageId", "=", first)
      .execute();

    await task.reachLimit();
    expect(await task.read()).toMatchObject({ inputQueuePaused: true, status: "failed" });
    expect(await task.runs()).toEqual([{ status: "failed", harnessInstanceId: task.first }]);
    expect(
      await database
        .selectFrom("threadInputs")
        .select(["messageId", "state"])
        .where("messageId", "in", [first, second])
        .orderBy("queueRank")
        .execute(),
    ).toEqual([
      { messageId: first, state: "cancelled" },
      { messageId: second, state: "pending" },
    ]);
  });

  it("goes on when the task was switched to another account before the limit", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const task = await taskWithTwoAccounts(storeFixture, "switched-before-limit");
    await database
      .updateTable("threads")
      .set({ harnessInstanceId: task.other })
      .where("id", "=", task.threadId)
      .execute();

    await task.reachLimit(new Date(Date.now() + 2 * hour).toISOString());
    expect((await task.read()).inputQueuePaused).toBe(false);
    await task.queue("Next");
    expect(await task.runs()).toEqual([
      { status: "failed", harnessInstanceId: task.first },
      { status: "queued", harnessInstanceId: task.other },
    ]);
  });
});
