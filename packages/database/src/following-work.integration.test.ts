import {
  createId,
  HarnessIdSchema,
  runTerminationUnprovenCode,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { recordBackgroundWork } from "./background-work-store.js";
import { withDatabaseTransaction } from "./connection.js";
import {
  continueAtMainComputer,
  followedAccounts,
  followingWork,
  markFollowingTasks,
  placeChoices,
  placeFollowingTasks,
  type FollowingAccount,
} from "./following-work.js";
import { commitPersonalMutation, repairPersonalStateInMigration } from "./personal-mutation.js";
import { writeAgentHomeSettings } from "./personal-fixture.test-support.js";
import { personalComputerGrant } from "./runner-store.js";
import { testRunnerDescriptor } from "./runner-fixture.test-support.js";
import {
  describeStore,
  pendingEvent,
  testContinuationIdentity,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { jsonValue } from "./store-primitives.js";
import { TriggerStore } from "./trigger-store.js";

const agentHome = "/Users/sam/Opensteer";

/** The change's own step, on tasks of the former main computer. */
function mark(f: StoreFixture, environmentId: EnvironmentId) {
  return withDatabaseTransaction(f.database, (transaction) =>
    repairPersonalStateInMigration(transaction, "current", () =>
      markFollowingTasks(transaction, [environmentId], agentHome),
    ),
  );
}

/** Another computer, with an account of the same engine: the new main one as far as work goes. */
async function newComputer(f: StoreFixture, userId: UserId) {
  await f.enablePersonalRemoteAccess();
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const id = `ren_${randomUUID()}`;
  await f.store.createRunnerEnrollment({
    allowedModules: personalComputerGrant,
    createdBy: userId,
    initialAccess: { use: true, browser: true, apps: true, files: true, agents: true },
    expiresAt: new Date(Date.now() + 600_000),
    id,
    idempotencyKey: id,
    name: "New computer",
    requestFingerprint: id,
    runnerKind: "local",
    tokenHash: `sha256:${id}`,
  });
  await f.store.enrollRunnerConnection({
    descriptor: testRunnerDescriptor({
      environmentId,
      name: "New computer",
      runnerId,
      runnerKind: "local",
    }),
    enrollmentTokenHash: `sha256:${id}`,
    publicKeyFingerprint: `sha256:${id}`,
    publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${id}\n-----END PUBLIC KEY-----\n`,
  });
  return { runnerId, environmentId };
}

async function account(f: StoreFixture, environmentId: EnvironmentId, like: HarnessInstanceId) {
  const { driverKind, sourceId } = await f.database
    .selectFrom("harnessInstances")
    .select(["driverKind", "sourceId"])
    .where("id", "=", like)
    .executeTakeFirstOrThrow();
  const created = await f.store.createHarnessInstance({
    config: {},
    driverKind: HarnessIdSchema.parse(driverKind),
    environmentId,
    name: "The same engine there",
    sourceId,
    stateKind: "isolated",
  });
  return new Map([[like, { harnessInstanceId: created.id }]]);
}

/** Stops the task's agent in the middle of its work for the change, as the seal does. */
async function cutOff(
  f: StoreFixture,
  task: Awaited<ReturnType<StoreFixture["startRunFixture"]>>,
): Promise<void> {
  // It has a conversation with its engine on the former computer.
  await f.database
    .updateTable("providerSessions")
    .set({ providerSessionReference: "native-there" })
    .where("threadId", "=", task.threadId)
    .execute();
  await f.store.enqueueRunnerControl({
    type: "run.interrupt",
    idempotencyKey: `cut-off-${task.run.id}`,
    keepQueueRunning: true,
    forMove: true,
    requestedBy: task.userId,
    runId: task.run.id,
    threadId: task.threadId,
  });
  await f.store.commitRunnerEvent({
    environmentId: task.environmentId,
    runnerBootId: task.runnerBootId,
    runnerId: task.runnerId,
    event: pendingEvent({
      environmentId: task.environmentId,
      bindingGeneration: task.bindingGeneration,
      runId: task.run.id,
      threadId: task.threadId,
      ordinal: 1,
      type: "run.interrupted",
      data: { status: "interrupted" },
    }),
  });
}

const row = (f: StoreFixture, threadId: ThreadId) =>
  f.database
    .selectFrom("threads")
    .select(["environmentId", "folder", "followsMainComputer", "unconfirmedStopRunId"])
    .where("id", "=", threadId)
    .executeTakeFirstOrThrow();

describeStore("work that follows the main computer", (test) => {
  test("is held from the change on, and goes on where the new main computer is", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("follow-held");
    const queued = await f.enqueueHumanTrigger({
      requestedBy: task.userId,
      threadId: task.threadId,
      content: [{ type: "text", text: "Queued" }],
      idempotencyKey: "follow-queued",
    });
    const triggers = new TriggerStore(f.database);
    const automation = async (
      name: string,
      source: Parameters<TriggerStore["create"]>[0]["source"],
    ) =>
      (
        await triggers.create({
          actorThreadId: null,
          anchorThreadId: task.threadId,
          createdBy: task.userId,
          idempotencyKey: name,
          name,
          script: { interpreter: null, text: "console.log('ok')" },
          source,
        })
      ).trigger.id;
    const daily = await automation("daily", {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
    });
    const watch = await automation("watch", { kind: "watch" });

    await mark(f, task.environmentId);
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 1_000) })
      .where("id", "=", daily)
      .execute();
    const { occurrences } = await triggers.claimDueSchedules();
    expect(occurrences).toHaveLength(1);
    const commands = [queued.command.id, occurrences[0]!.commandId];
    for (const id of commands) expect(await f.store.claimCommand(id, "early")).toBeNull();
    expect((await f.store.listPendingCommands()).filter(({ id }) => commands.includes(id))).toEqual(
      [],
    );

    const there = await newComputer(f, task.userId);
    expect((await followedAccounts(f.database)).map((one) => one.harnessInstanceId)).toEqual([
      task.harnessInstance.id,
    ]);
    // Without an account there it goes on waiting.
    const place = (accounts: Parameters<typeof placeFollowingTasks>[1]["accounts"]) =>
      placeFollowingTasks(f.database, {
        environmentId: there.environmentId,
        accounts,
        after: null,
      });
    // Its account has no counterpart there yet, or was not even looked for: the next round is due.
    expect(await place(new Map([[task.harnessInstance.id, null]]))).toMatchObject({ placed: 0 });
    await expect(place(new Map())).rejects.toMatchObject({ code: "conflict", retryable: true });
    const accounts = await account(f, there.environmentId, task.harnessInstance.id);
    expect(await place(accounts)).toMatchObject({ placed: 1 });
    expect(await place(accounts)).toEqual({ last: null, placed: 0 });

    const moved = { environmentId: there.environmentId };
    expect(await row(f, task.threadId)).toMatchObject({ ...moved, followsMainComputer: false });
    expect(
      await f.database
        .selectFrom("runs")
        .select(["environmentId", "harnessInstanceId", "status"])
        .where("id", "=", queued.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      ...moved,
      harnessInstanceId: accounts.get(task.harnessInstance.id)!.harnessInstanceId,
      status: "queued",
    });
    expect(
      await f.database
        .selectFrom("triggerOccurrences")
        .select(["environmentId", "status"])
        .where("triggerId", "=", daily)
        .execute(),
    ).toEqual([{ ...moved, status: "pending" }]);
    expect(
      await f.database
        .selectFrom("triggerWatchActivations")
        .select(["environmentId", "desired"])
        .where("triggerId", "=", watch)
        .orderBy("createdAt")
        .execute(),
    ).toEqual([
      { environmentId: task.environmentId, desired: "stopped" },
      { ...moved, desired: "active" },
    ]);
    for (const id of commands)
      expect((await f.store.claimCommand(id, "there"))?.command.environmentId).toBe(
        there.environmentId,
      );
  });

  test("goes on in the middle of a Run that was cut off for the change, in a conversation of its own there", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("follow-cut-off");
    await cutOff(f, task);
    await mark(f, task.environmentId);
    const there = await newComputer(f, task.userId);
    const accounts = await account(f, there.environmentId, task.harnessInstance.id);
    expect(
      await placeFollowingTasks(f.database, {
        environmentId: there.environmentId,
        accounts,
        after: null,
      }),
    ).toMatchObject({ placed: 1 });

    await f.database
      .updateTable("runners")
      .set({ capabilities: jsonValue(["earlier-boots-contained-v1"]) })
      .where("id", "=", there.runnerId)
      .execute();
    const start = async () => {
      const execute = (await f.store.listPendingCommands()).find(
        ({ runId, type }) => runId === task.run.id && type === "run.execute",
      )!;
      expect(execute.environmentId).toBe(there.environmentId);
      expect(await f.store.claimCommand(execute.id, "follow-dispatcher")).not.toBeNull();
      return f.store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: accounts.get(task.harnessInstance.id)!.harnessInstanceId,
        leaseTokenHash: `follow-cut-off-lease-${execute.id}`,
        runnerBootId: "boot-there",
        runnerId: there.runnerId,
        runId: task.run.id,
        threadId: task.threadId,
      });
    };
    let bound = await start();
    expect(bound.bindingGeneration).toBeGreaterThan(task.bindingGeneration);
    const sessions = await f.database
      .selectFrom("providerSessions")
      .select(["active", "providerSessionReference"])
      .where("threadId", "=", task.threadId)
      .orderBy("createdAt")
      .execute();
    // The former computer keeps its own, for the day the task comes back.
    expect(sessions).toEqual([
      { active: false, providerSessionReference: "native-there" },
      { active: true, providerSessionReference: null },
    ]);
    const interrupted = (ordinal: number, lost = false) =>
      f.store.commitRunnerEvent({
        environmentId: there.environmentId,
        runnerBootId: "boot-there",
        runnerId: there.runnerId,
        event: pendingEvent({
          environmentId: there.environmentId,
          bindingGeneration: bound.bindingGeneration,
          runId: task.run.id,
          threadId: task.threadId,
          ordinal,
          type: "run.interrupted",
          data: { status: "interrupted", ...(lost ? { cause: "lease-lost" as const } : {}) },
        }),
      });
    // Further switches go on from where it is now, not where it began.
    for (const ordinal of [2, 3]) {
      await f.store.enqueueRunnerControl({
        type: "run.interrupt",
        idempotencyKey: `follow-cut-off-stop-${ordinal}`,
        keepQueueRunning: true,
        forMove: true,
        requestedBy: task.userId,
        runId: task.run.id,
        threadId: task.threadId,
      });
      await interrupted(ordinal);
      bound = await start();
    }
    // Three planned stops must not spend the three recoveries allowed for crashes.
    await interrupted(4, true);
    bound = await start();
    // Those stops were for attempts before this one: what ends now ends for good.
    await interrupted(5);
    expect(
      await f.database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", task.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "interrupted" });
  });

  test("keeps a cut-off Run on the account it was working with, or waits, though the task has another by now", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("follow-own-account");
    const other = await f.store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("cursor"),
      environmentId: task.environmentId,
      name: "Cursor",
      stateKind: "ambient",
    });
    // The person gives the task another account while its agent works, and then switches.
    await f.database
      .updateTable("threads")
      .set({ harnessInstanceId: other.id })
      .where("id", "=", task.threadId)
      .execute();
    await cutOff(f, task);
    await mark(f, task.environmentId);
    const remove = (id: HarnessInstanceId) =>
      f.database
        .updateTable("harnessInstances")
        .set({ removedAt: new Date() })
        .where("id", "=", id)
        .execute();
    // Off the computer's own list, as an engine's first account is, nothing but the Run names it.
    await remove(task.harnessInstance.id);
    for (const only of [undefined, task.threadId])
      expect(
        new Set((await followedAccounts(f.database, only)).map((one) => one.harnessInstanceId)),
      ).toEqual(new Set([task.harnessInstance.id, other.id]));

    const there = await newComputer(f, task.userId);
    const { environmentId } = there;
    const others = await account(f, environmentId, other.id);
    const now = async () => ({
      run: await f.database
        .selectFrom("runs")
        .select(["environmentId", "harnessInstanceId", "status"])
        .where("id", "=", task.run.id)
        .executeTakeFirstOrThrow(),
      task: await f.database
        .selectFrom("threads")
        .select(["environmentId", "harnessInstanceId", "followsMainComputer"])
        .where("id", "=", task.threadId)
        .executeTakeFirstOrThrow(),
    });
    const place = (accounts: Parameters<typeof placeFollowingTasks>[1]["accounts"]) =>
      placeFollowingTasks(f.database, { environmentId, accounts, after: null });
    // Its own isn't there, or not any more: it waits, and goes to no other by anybody's word.
    const before = await now();
    expect(before.task.followsMainComputer).toBe(true);
    expect(await place(others)).toMatchObject({ placed: 0 });
    const gone = await account(f, environmentId, task.harnessInstance.id);
    await remove(gone.get(task.harnessInstance.id)!.harnessInstanceId);
    // Removed only after the accounts were matched: they are matched again.
    await expect(place(new Map([...gone, ...others]))).rejects.toMatchObject({
      code: "conflict",
      retryable: true,
    });
    await expect(
      continueAtMainComputer(f.database, {
        ownerId: task.userId,
        threadId: task.threadId,
        environmentId,
        accounts: others,
        connectedBootId: null,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Stop it first"),
    });
    expect(await now()).toEqual(before);

    const own = await account(f, environmentId, task.harnessInstance.id);
    const { harnessInstanceId: ownThere } = own.get(task.harnessInstance.id)!;
    expect(await place(new Map([...own, ...others]))).toMatchObject({ placed: 1 });
    expect(await now()).toEqual({
      run: { environmentId, harnessInstanceId: ownThere, status: "queued" },
      task: { environmentId, ...others.get(other.id)!, followsMainComputer: false },
    });
    // It starts there with that account, and the task keeps the one the person chose.
    await f.database
      .updateTable("runners")
      .set({ capabilities: jsonValue(["earlier-boots-contained-v1"]) })
      .where("id", "=", there.runnerId)
      .execute();
    const execute = (await f.store.listPendingCommands()).find(
      ({ runId, type }) => runId === task.run.id && type === "run.execute",
    )!;
    expect(await f.store.claimCommand(execute.id, "follow-dispatcher")).not.toBeNull();
    await f.store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: ownThere,
      leaseTokenHash: "follow-own-account-lease",
      runnerBootId: "boot-there",
      runnerId: there.runnerId,
      runId: task.run.id,
      threadId: task.threadId,
    });
    expect(await now()).toMatchObject({
      run: { harnessInstanceId: ownThere },
      task: others.get(other.id)!,
    });
  });

  test("ends a Run for good that the company stops while a change cuts it off, and says why", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("follow-company-stop");
    const why = "Not allowed by Acme.";
    // Recorded one after the other: first the change's stop, then the company's.
    for (const stop of [{ forMove: true as const }, { companyStop: why }])
      await f.store.enqueueRunnerControl({
        type: "run.interrupt",
        idempotencyKey: `follow-company-stop-${Object.keys(stop)[0]}`,
        keepQueueRunning: true,
        requestedBy: task.userId,
        runId: task.run.id,
        threadId: task.threadId,
        ...stop,
      });
    await f.store.commitRunnerEvent({
      environmentId: task.environmentId,
      runnerBootId: task.runnerBootId,
      runnerId: task.runnerId,
      event: pendingEvent({
        environmentId: task.environmentId,
        bindingGeneration: task.bindingGeneration,
        runId: task.run.id,
        threadId: task.threadId,
        ordinal: 1,
        type: "run.interrupted",
        data: { status: "interrupted" },
      }),
    });
    expect(
      await f.database
        .selectFrom("runs")
        .select(["status", "failure"])
        .where("id", "=", task.run.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "failed",
      failure: { code: "agents-not-allowed", message: why, retryable: false },
    });
  });

  test("goes on in every Run that was cut off, beside what else waits in their tasks", async ({
    storeFixture: f,
  }) => {
    const tasks = [];
    for (const name of ["follow-many-1", "follow-many-2", "follow-many-3"])
      tasks.push(await f.startRunFixture(name));
    const [first] = tasks;
    const triggers = new TriggerStore(f.database);
    for (const [index, task] of tasks.entries()) {
      await triggers.create({
        actorThreadId: null,
        anchorThreadId: task.threadId,
        createdBy: task.userId,
        idempotencyKey: `follow-many-watch-${index}`,
        name: `Watch ${index}`,
        script: { interpreter: null, text: "console.log('ok')" },
        source: { kind: "watch" },
      });
      const { harnessInstance, thread } = task;
      await f.store.enqueueThreadInput({
        requestedBy: task.userId,
        threadId: task.threadId,
        content: [{ type: "text", text: "Waiting behind it" }],
        idempotencyKey: `follow-many-waiting-${index}`,
        policy: "queue",
        source: { kind: "human" },
        execution: {
          harnessInstanceId: harnessInstance.id,
          modelSelection: thread.modelSelection,
        },
      });
      await f.store.enqueueRunnerControl({
        type: "run.interrupt",
        idempotencyKey: `follow-many-stop-${index}`,
        keepQueueRunning: true,
        forMove: true,
        requestedBy: task.userId,
        runId: task.run.id,
        threadId: task.threadId,
      });
      await f.store.commitRunnerEvent({
        environmentId: task.environmentId,
        runnerBootId: task.runnerBootId,
        runnerId: task.runnerId,
        event: pendingEvent({
          environmentId: task.environmentId,
          bindingGeneration: task.bindingGeneration,
          runId: task.run.id,
          threadId: task.threadId,
          ordinal: 1,
          type: "run.interrupted",
          data: { status: "interrupted" },
        }),
      });
      await mark(f, task.environmentId);
    }
    const there = await newComputer(f, first!.userId);
    const accounts = new Map<HarnessInstanceId, FollowingAccount>();
    for (const task of tasks)
      for (const [id, one] of await account(f, there.environmentId, task.harnessInstance.id))
        accounts.set(id, one);

    // The lock-order checker reads every row this takes.
    expect(
      await placeFollowingTasks(f.database, {
        environmentId: there.environmentId,
        accounts,
        after: null,
      }),
    ).toMatchObject({ placed: 3 });

    for (const task of tasks)
      expect(
        await f.database
          .selectFrom("runs")
          .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
          .select(["runs.environmentId", "runs.status", "providerSessions.harnessInstanceId"])
          .where("runs.id", "=", task.run.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        environmentId: there.environmentId,
        status: "queued",
        harnessInstanceId: accounts.get(task.harnessInstance.id)!.harnessInstanceId,
      });
  });

  test("has the person's choices name the accounts of the new main computer, once", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("follow-choices");
    const there = await newComputer(f, task.userId);
    const { modelSelection } = task.thread;
    const choice = (harnessInstanceId: HarnessInstanceId, environmentId = there.environmentId) => ({
      environmentId,
      harnessInstanceId,
      modelSelection,
    });
    const former = task.harnessInstance.id;
    const elsewhere = choice(former, task.environmentId);
    // The person took this one away before: it doesn't come back by an old choice.
    const [removed] = (await account(f, task.environmentId, former)).values();
    await f.database
      .updateTable("harnessInstances")
      .set({ removedAt: new Date() })
      .where("id", "=", removed!.harnessInstanceId)
      .execute();
    const lost = choice(removed!.harnessInstanceId);
    const accounts = await account(f, there.environmentId, former);
    const now = accounts.get(former)!.harnessInstanceId;
    // Left there by the change (`deployment-adoption.ts`), beside one the person made since.
    for (const selection of [choice(now), lost, choice(former), elsewhere])
      await f.store.rememberExecutionChoice(task.userId, { selection });
    expect(await followedAccounts(f.database)).toMatchObject([{ harnessInstanceId: former }]);

    await placeChoices(f.database, { environmentId: there.environmentId, accounts });

    expect((await f.store.getExecutionPreferences(task.userId)).history).toEqual([
      elsewhere,
      choice(now),
      lost,
    ]);
    expect(await followedAccounts(f.database)).toEqual([]);
  });

  test("takes along an account of the computer's own once settings.json names it", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("follow-settings");
    const [named, unnamed] = await Promise.all(
      ["cursor", "grok"].map((driverKind) =>
        f.store.createHarnessInstance({
          config: {},
          driverKind: HarnessIdSchema.parse(driverKind),
          environmentId: task.environmentId,
          name: driverKind,
          stateKind: "ambient",
        }),
      ),
    );
    await f.database
      .updateTable("personalSettings")
      .set({ agentHomeComputerId: task.runnerId })
      .execute();
    await writeAgentHomeSettings(f.database, {
      backgroundModels: { excludedAccounts: [named!.id] },
    });
    // Nothing waits, so nothing is asked for.
    expect(await followedAccounts(f.database)).toEqual([]);
    await mark(f, task.environmentId);
    const followed = (await followedAccounts(f.database)).map((one) => one.harnessInstanceId);
    expect(followed).toContain(named!.id);
    expect(followed).not.toContain(unnamed!.id);
  });

  test("moves a waiting message with the AI picked for it, to that one's counterpart", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("follow-picked");
    const { driverKind, sourceId } = task.harnessInstance;
    const other = await f.store.createHarnessInstance({
      config: {},
      driverKind,
      environmentId: task.environmentId,
      name: "Work",
      sourceId,
      stateKind: "isolated",
    });
    const { modelSelection } = task.thread;
    const send = (name: string, harnessInstanceId?: HarnessInstanceId) =>
      f.store.enqueueThreadInput({
        requestedBy: task.userId,
        threadId: task.threadId,
        content: [{ type: "text", text: name }],
        idempotencyKey: name,
        policy: "queue",
        source: { kind: "human" },
        ...(harnessInstanceId ? { execution: { harnessInstanceId, modelSelection } } : {}),
      });
    const first = await send("follow-picked-first", other.id);
    await send("follow-picked-second");
    await mark(f, task.environmentId);
    expect((await followedAccounts(f.database)).map((one) => one.harnessInstanceId)).toEqual(
      [task.harnessInstance.id, other.id].sort(),
    );

    const there = await newComputer(f, task.userId);
    const [own, picked] = [
      await account(f, there.environmentId, task.harnessInstance.id),
      await account(f, there.environmentId, other.id),
    ];
    await placeFollowingTasks(f.database, {
      environmentId: there.environmentId,
      accounts: new Map([...own, ...picked]),
      after: null,
    });

    const counterpart = picked.get(other.id)!.harnessInstanceId;
    expect(
      await f.database
        .selectFrom("runs")
        .select(["environmentId", "harnessInstanceId"])
        .where("id", "=", first.run!.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ environmentId: there.environmentId, harnessInstanceId: counterpart });
    expect(
      (
        await f.database
          .selectFrom("threadInputs")
          .innerJoin("messages", "messages.id", "threadInputs.messageId")
          .select("execution")
          .where("threadInputs.threadId", "=", task.threadId)
          .where("state", "=", "pending")
          .orderBy("messages.sequence")
          .execute()
      ).map(({ execution }) => execution),
    ).toEqual([{ harnessInstanceId: counterpart, modelSelection }, null]);
  });

  for (const road of ["follows", "is continued by the person"] as const)
    test(`tells a task that ${road} what it left running, before anything starts there`, async ({
      storeFixture: f,
    }) => {
      const task = await f.startRunFixture(`follow-background-${road.length}`);
      await f.database
        .updateTable("runs")
        .set({ status: "completed", completedAt: new Date() })
        .where("id", "=", task.run.id)
        .execute();
      await recordBackgroundWork(
        f.database,
        { environmentIds: [task.environmentId], runnerBootId: "former-boot" },
        {
          threadId: task.threadId,
          sequence: 1,
          items: [{ id: "one", kind: "command", label: "npm run dev" }],
        },
      );
      const next = await f.enqueueHumanTrigger({
        requestedBy: task.userId,
        threadId: task.threadId,
        content: [{ type: "text", text: "Go on" }],
        idempotencyKey: `follow-background-next-${road.length}`,
      });
      if (road === "follows") await mark(f, task.environmentId);
      const there = await newComputer(f, task.userId);
      const accounts = await account(f, there.environmentId, task.harnessInstance.id);
      const move = (database: typeof f.database) =>
        road === "follows"
          ? placeFollowingTasks(database, {
              environmentId: there.environmentId,
              accounts,
              after: null,
            })
          : continueAtMainComputer(database, {
              ownerId: task.userId,
              threadId: task.threadId,
              environmentId: there.environmentId,
              accounts,
              connectedBootId: null,
            });
      const now = async () => ({
        ...(await f.database
          .selectFrom("threads")
          .select(["environmentId", "backgroundWork"])
          .where("id", "=", task.threadId)
          .executeTakeFirstOrThrow()),
        told: await f.database
          .selectFrom("messages")
          .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
          .select(["messages.id", "messages.content"])
          .where("messages.threadId", "=", task.threadId)
          .where("threadInputs.policy", "=", "report")
          .execute(),
      });

      // A Home that stops before the commit has moved nothing and told nothing.
      const before = await now();
      expect(before).toMatchObject({ environmentId: task.environmentId, told: [] });
      await expect(
        commitPersonalMutation(f.database, async (transaction) => {
          await move(transaction);
          throw new Error("The Home stopped");
        }),
      ).rejects.toThrow("The Home stopped");
      expect(await now()).toEqual(before);

      await move(f.database);
      await move(f.database);
      const moved = await now();
      expect(moved).toMatchObject({ environmentId: there.environmentId, backgroundWork: null });
      expect(moved.told).toHaveLength(1);
      expect(JSON.stringify(moved.told[0]!.content)).toContain("It may still be running there.");

      // The message that waited starts at once, and its Run has the notice.
      expect((await f.store.claimCommand(next.command.id, "there"))?.command.environmentId).toBe(
        there.environmentId,
      );
      const { reportContext } = await f.database
        .selectFrom("runs")
        .select("reportContext")
        .where("id", "=", next.run.id)
        .executeTakeFirstOrThrow();
      expect(reportContext?.messageIds).toEqual([moved.told[0]!.id]);
    });

  test("tells several tasks that move in one commit", async ({ storeFixture: f }) => {
    const tasks = [
      await f.startRunFixture("follow-several-1"),
      await f.startRunFixture("follow-several-2"),
      await f.startRunFixture("follow-several-3"),
    ];
    for (const task of tasks) {
      await f.database
        .updateTable("runs")
        .set({ status: "completed", completedAt: new Date() })
        .where("id", "=", task.run.id)
        .execute();
      await recordBackgroundWork(
        f.database,
        { environmentIds: [task.environmentId], runnerBootId: "former-boot" },
        {
          threadId: task.threadId,
          sequence: 1,
          items: [{ id: "one", kind: "command", label: "npm run dev" }],
        },
      );
      await mark(f, task.environmentId);
    }
    const there = await newComputer(f, tasks[0]!.userId);
    const accounts = new Map<HarnessInstanceId, FollowingAccount>();
    for (const { harnessInstance } of tasks)
      if (!accounts.has(harnessInstance.id))
        for (const [from, to] of await account(f, there.environmentId, harnessInstance.id))
          accounts.set(from, to);
    expect(
      await placeFollowingTasks(f.database, {
        environmentId: there.environmentId,
        accounts,
        after: null,
      }),
    ).toMatchObject({ placed: tasks.length });
    const told = await f.database
      .selectFrom("threadInputs")
      .select("threadId")
      .where("policy", "=", "report")
      .execute();
    expect(told.map(({ threadId }) => threadId).sort()).toEqual(
      tasks.map(({ threadId }) => threadId).sort(),
    );
  });

  test("waits for a computer that never confirmed a stop, or for the person's word", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("follow-unconfirmed");
    await f.database
      .updateTable("runs")
      .set({
        status: "failed",
        completedAt: new Date(),
        failure: JSON.stringify({
          code: runTerminationUnprovenCode,
          message: "Nobody saw it stop",
          retryable: false,
          status: "failed",
        }) as never,
      })
      .where("id", "=", task.run.id)
      .execute();
    await f.database
      .updateTable("threads")
      .set({ status: "failed", unconfirmedStopRunId: task.run.id })
      .where("id", "=", task.threadId)
      .execute();
    await mark(f, task.environmentId);
    const there = await newComputer(f, task.userId);
    const accounts = await account(f, there.environmentId, task.harnessInstance.id);
    expect(
      await placeFollowingTasks(f.database, {
        environmentId: there.environmentId,
        accounts,
        after: null,
      }),
    ).toEqual({ last: task.threadId, placed: 0 });
    expect(await row(f, task.threadId)).toMatchObject({
      environmentId: task.environmentId,
      followsMainComputer: true,
    });

    const go = (ownerId = task.userId) =>
      continueAtMainComputer(f.database, {
        ownerId,
        threadId: task.threadId,
        environmentId: there.environmentId,
        accounts,
        connectedBootId: null,
      });
    await expect(go(createId("user"))).rejects.toMatchObject({ code: "not_found" });
    await go();
    await go();
    expect(await row(f, task.threadId)).toEqual({
      environmentId: there.environmentId,
      folder: null,
      followsMainComputer: false,
      unconfirmedStopRunId: null,
    });
    // How that Run ended is still not known.
    expect(
      await f.database
        .selectFrom("runs")
        .select(["status", "failure", "environmentId"])
        .where("id", "=", task.run.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      status: "failed",
      failure: { code: runTerminationUnprovenCode },
      environmentId: task.environmentId,
    });
  });

  test("stays with a folder outside Agent home until the person goes on without it, never while it works", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("follow-folder");
    const inFolder = (folder: string | null) =>
      f.database.updateTable("threads").set({ folder }).where("id", "=", task.threadId).execute();
    const { ownerId } = await f.database
      .updateTable("personalSettings")
      .set({ agentHomeComputerId: task.runnerId as RunnerId, agentHomePath: agentHome })
      .returning("ownerId")
      .executeTakeFirstOrThrow();
    for (const [folder, inside] of [
      [`${agentHome}/taxes`, "taxes"],
      [agentHome, null],
      ["taxes", "taxes"],
    ] as const) {
      await inFolder(folder);
      expect(await followingWork(f.database, ownerId)).toMatchObject({
        tasks: 1,
        staying: { tasks: 0 },
      });
      await mark(f, task.environmentId);
      expect(await row(f, task.threadId)).toMatchObject({
        folder: inside,
        followsMainComputer: true,
      });
      await f.database.updateTable("threads").set({ followsMainComputer: false }).execute();
    }
    await inFolder("/Users/sam/code");
    expect(await followingWork(f.database, ownerId)).toEqual({
      tasks: 0,
      automations: 0,
      staying: { tasks: 1, automations: 0, folders: ["/Users/sam/code"] },
    });
    await mark(f, task.environmentId);
    expect(await row(f, task.threadId)).toMatchObject({
      folder: "/Users/sam/code",
      followsMainComputer: false,
    });

    const there = await newComputer(f, task.userId);
    const accounts = await account(f, there.environmentId, task.harnessInstance.id);
    const go = () =>
      continueAtMainComputer(f.database, {
        ownerId: task.userId,
        threadId: task.threadId,
        environmentId: there.environmentId,
        accounts,
        connectedBootId: null,
      });
    await expect(go()).rejects.toMatchObject({ code: "conflict" });
    expect(await row(f, task.threadId)).toMatchObject({ environmentId: task.environmentId });
    await f.database
      .updateTable("runs")
      .set({ status: "completed", completedAt: new Date() })
      .where("id", "=", task.run.id)
      .execute();
    await go();
    expect(await row(f, task.threadId)).toMatchObject({
      environmentId: there.environmentId,
      folder: null,
    });
  });

  /** A task with a watch that runs on its computer, and what the Home says of each. */
  async function watched(f: StoreFixture, name: string) {
    const task = await f.createRunFixture(name);
    const triggers = new TriggerStore(f.database);
    const { trigger } = await triggers.create({
      actorThreadId: null,
      anchorThreadId: task.threadId,
      createdBy: task.userId,
      idempotencyKey: name,
      name,
      script: { interpreter: null, text: "setInterval(() => {}, 1000);" },
      source: { kind: "watch" },
    });
    const connects = async (
      on: { readonly environmentId: EnvironmentId; readonly runnerId: RunnerId },
      runnerBootId: string,
      earlierBootsContained = true,
    ) =>
      (
        await triggers.reconcileWatchesForRunner({
          earlierBootsContained,
          environmentId: on.environmentId,
          leaseExpiresAt: new Date(Date.now() + 60_000),
          runnerBootId,
          runnerConnectionGeneration: 1,
          runnerId: on.runnerId,
        })
      ).activations.map(({ activation }) => activation);
    const reports = (
      activation: Awaited<ReturnType<typeof connects>>[number],
      observed: "running" | "stopped",
    ) =>
      triggers.applyWatchStatus({
        activationId: activation.id,
        executionGeneration: activation.executionGeneration,
        healthySince: null,
        lastError: null,
        lastExitCode: null,
        observed,
        restartCount: 0,
        runnerBootId: activation.runnerBootId!,
        runnerConnectionGeneration: activation.runnerConnectionGeneration!,
        runnerId: activation.runnerId!,
        stderrTail: "",
        stdoutTail: "",
      });
    const former = { environmentId: task.environmentId, runnerId: task.runnerId as RunnerId };
    const [running] = await connects(former, "former-boot-1");
    await reports(running!, "running");
    const activations = () =>
      f.database
        .selectFrom("triggerWatchActivations")
        .select(["environmentId", "desired", "observed"])
        .where("triggerId", "=", trigger.id)
        .orderBy("createdAt")
        .execute();
    await mark(f, task.environmentId);
    const there = await newComputer(f, task.userId);
    const accounts = await account(f, there.environmentId, task.harnessInstance.id);
    return {
      task,
      triggers,
      running: running!,
      former,
      there,
      connects,
      reports,
      activations,
      place: async () =>
        (
          await placeFollowingTasks(f.database, {
            environmentId: there.environmentId,
            accounts,
            after: null,
          })
        ).placed,
      go: (connectedBootId: string | null) =>
        continueAtMainComputer(f.database, {
          ownerId: task.userId,
          threadId: task.threadId,
          environmentId: there.environmentId,
          accounts,
          connectedBootId,
        }),
    };
  }

  test("starts no watch on the former computer that is back first, and moves it once that has ended", async ({
    storeFixture: f,
  }) => {
    const w = await watched(f, "watch-back-first");
    expect(await w.triggers.watchOwnerForWake(w.former.environmentId)).toBeUndefined();
    // Back, and unable to show that what it ran before has ended: nothing starts, nothing moves.
    expect(await w.connects(w.former, "former-boot-2", false)).toEqual([]);
    expect(await w.place()).toBe(0);
    // Back with that shown.
    expect(await w.connects(w.former, "former-boot-3")).toEqual([]);
    expect(await w.activations()).toEqual([
      { environmentId: w.former.environmentId, desired: "active", observed: "stopped" },
    ]);
    expect(await w.connects(w.former, "former-boot-3")).toEqual([]);
    expect(await w.place()).toBe(1);
    expect(await w.connects(w.former, "former-boot-3")).toEqual([]);
    expect(await w.connects(w.there, "new-boot-1")).toHaveLength(1);
    expect(await w.activations()).toEqual([
      { environmentId: w.former.environmentId, desired: "stopped", observed: "stopped" },
      { environmentId: w.there.environmentId, desired: "active", observed: "starting" },
    ]);
  });

  test("keeps a task with a watch where it is while the former computer is away", async ({
    storeFixture: f,
  }) => {
    const w = await watched(f, "watch-away");
    expect(await w.place()).toBe(0);
    expect(await w.connects(w.there, "new-boot-1")).toEqual([]);
    expect(await row(f, w.task.threadId)).toMatchObject({
      environmentId: w.former.environmentId,
      followsMainComputer: true,
    });
    // Its own word that the program ended is as good as a new boot.
    await w.reports(w.running, "stopped");
    expect(await w.place()).toBe(1);
    expect(await w.connects(w.there, "new-boot-1")).toHaveLength(1);
  });

  test("goes on past a watch nobody saw end at the person's word, and stops it on the former computer", async ({
    storeFixture: f,
  }) => {
    const w = await watched(f, "watch-continue");
    // It is seen to run there now: theirs to pause first, as a Run is theirs to stop.
    await expect(w.go(w.running.runnerBootId)).rejects.toMatchObject({ code: "conflict" });
    expect(await w.activations()).toHaveLength(1);
    await w.go(null);
    expect(await w.connects(w.there, "new-boot-1")).toHaveLength(1);
    // The former computer, still in the boot it was in, is told to run nothing.
    expect(await w.connects(w.former, w.running.runnerBootId!)).toEqual([]);
    await w.reports(w.running, "stopped");
    expect(await w.activations()).toEqual([
      { environmentId: w.former.environmentId, desired: "stopped", observed: "stopped" },
      { environmentId: w.there.environmentId, desired: "active", observed: "starting" },
    ]);
  });

  test("starts its watch again where it was when that computer became the main one again", async ({
    storeFixture: f,
  }) => {
    const w = await watched(f, "watch-home");
    expect(await w.connects(w.former, "former-boot-2")).toEqual([]);
    await placeFollowingTasks(f.database, {
      environmentId: w.former.environmentId,
      accounts: new Map(),
      after: null,
    });
    expect(await w.connects(w.former, "former-boot-2")).toHaveLength(1);
  });
});
