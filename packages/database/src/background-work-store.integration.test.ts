import {
  backgroundAgentLostText,
  backgroundEndedCause,
  backgroundWakeCause,
  ContentPartSchema,
  createId,
} from "@opensteer/core";
import type { BackgroundWorkItem } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import {
  backgroundWorkStands,
  backgroundWorkToStop,
  endLostBackgroundWork,
  endUnfoundedBackgroundWork,
  recordBackgroundReport,
  recordBackgroundWork,
  runningOnComputer,
  stopBackgroundWork,
} from "./background-work-store.js";
import { withDatabaseTransaction } from "./connection.js";
import { holdAfterRestore, settleRestoredWork } from "./deployment-adoption.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { detailThreadValue } from "./personal-snapshot-store.js";
import { threadIsQuiet } from "./quiet-tasks.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { threadPathLinks } from "./store-primitives.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";

const server: BackgroundWorkItem = { id: "one", kind: "command", label: "npm run dev" };

/** A task whose reply has ended on a computer that is still there. */
async function finishedTask(fixture: StoreFixture, name: string) {
  const { database, store, startRunFixture } = fixture;
  const { thread, userId, environmentId, runnerId, run } = await startRunFixture(name);
  await commitPersonalMutation(database, (tx) =>
    finalizeRunTransaction(tx, {
      runId: run.id,
      status: "completed",
      source: "runner",
      links: threadPathLinks,
      queuedInputCancellation: "seed-input",
      completedAt: new Date(),
    }),
  );
  let sequence = 0;
  const computer = { environmentIds: [environmentId], runnerBootId: "boot-one" };
  return {
    environmentId,
    runnerId,
    thread,
    userId,
    computer,
    run,
    list: (items: readonly BackgroundWorkItem[], from: Partial<typeof computer> = {}) =>
      recordBackgroundWork(
        database,
        { ...computer, ...from },
        { threadId: thread.id, sequence: ++sequence, items },
      ),
    report: (text: string, wakes: boolean, reportId: string = crypto.randomUUID()) =>
      recordBackgroundReport(database, [environmentId], {
        reportId,
        threadId: thread.id,
        runId: run.id,
        text,
        wakes,
      }),
    shown: async () =>
      (await commitPersonalMutation(database, (tx) => detailThreadValue(tx, userId, thread.id)))
        ?.backgroundWork,
    runs: () =>
      database
        .selectFrom("runs")
        .select(["id", "status"])
        .where("threadId", "=", thread.id)
        .execute(),
    told: async () =>
      (
        await database
          .selectFrom("messages")
          .innerJoin("threadInputs", "threadInputs.messageId", "messages.id")
          .select([
            "messages.author",
            "messages.content",
            "threadInputs.policy",
            "threadInputs.state",
          ])
          .where("messages.threadId", "=", thread.id)
          .where("messages.kind", "=", "continuation")
          .orderBy("messages.sequence")
          .execute()
      ).map(({ author, content, policy, state }) => ({
        cause: author.kind === "platform" ? author.cause : null,
        text: ContentPartSchema.array()
          .parse(content)
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(""),
        policy,
        state,
      })),
    done: () =>
      store.setThreadDone({
        done: true,
        idempotencyKey: `${name}-done`,
        requestedBy: userId,
        threadId: thread.id,
      }),
  };
}

describeStore("Work a task left running", (it) => {
  it("shows the newest list from the task's own computer", async ({ storeFixture: fixture }) => {
    const task = await finishedTask(fixture, "background-list");
    expect(await task.shown()).toBeUndefined();
    await task.list([server]);
    expect(await task.shown()).toEqual({ items: [server] });
    await task.list([], { environmentIds: [createId("environment")] });
    await recordBackgroundWork(fixture.database, task.computer, {
      threadId: task.thread.id,
      sequence: 1,
      items: [],
    });
    expect(await task.shown()).toEqual({ items: [server] });
    await task.list([]);
    expect(await task.shown()).toBeUndefined();
  });

  it("starts one turn from news, however often its computer repeats it", async ({
    storeFixture: fixture,
  }) => {
    const task = await finishedTask(fixture, "background-wake");
    const id = crypto.randomUUID();
    await task.report("The build finished.", true, id);
    await task.report("The build finished.", true, id);
    expect(await task.told()).toMatchObject([
      { cause: backgroundWakeCause, text: "The build finished." },
    ]);
    expect(await task.runs()).toHaveLength(2);
    await recordBackgroundReport(fixture.database, [createId("environment")], {
      reportId: crypto.randomUUID(),
      threadId: task.thread.id,
      runId: task.run.id,
      text: "From another computer",
      wakes: true,
    });
    expect(await task.told()).toHaveLength(1);
  });

  it("tells the task what ended without it, and starts nothing", async ({
    storeFixture: fixture,
  }) => {
    const task = await finishedTask(fixture, "background-ended");
    await task.report("Stopped to free memory on this computer.\n- npm run dev", false);
    expect(await task.told()).toMatchObject([
      { cause: backgroundEndedCause, policy: "report", state: "pending" },
    ]);
    expect(await task.runs()).toHaveLength(1);
  });

  it("tells each task once what a restart ended", async ({ storeFixture: fixture }) => {
    const { database } = fixture;
    const task = await finishedTask(fixture, "background-restart");
    await task.list([server]);
    await endLostBackgroundWork(database, task.runnerId, "boot-one");
    expect(await task.shown()).toEqual({ items: [server] });
    for (let n = 0; n < 2; n++) await endLostBackgroundWork(database, task.runnerId, "boot-two");
    expect(await task.shown()).toBeUndefined();
    expect(await task.told()).toMatchObject([
      {
        cause: backgroundEndedCause,
        policy: "report",
        text: "Stopped when Opensteer restarted on this computer.\n- npm run dev",
      },
    ]);
    // The new boot counts its own lists from one.
    await recordBackgroundWork(
      database,
      { ...task.computer, runnerBootId: "boot-two" },
      { threadId: task.thread.id, sequence: 1, items: [server] },
    );
    expect(await task.shown()).toEqual({ items: [server] });
    await endLostBackgroundWork(database, task.runnerId, null);
    expect((await task.told()).at(-1)?.text).toMatch(/this computer was removed/u);
  });

  it("checks a revoked agent again before marking background work for stop", async ({
    storeFixture: fixture,
  }) => {
    const task = await finishedTask(fixture, "revoked-stop");
    await task.list([server]);
    await expect(
      stopBackgroundWork(fixture.database, {
        requestedBy: task.userId,
        threadId: task.thread.id,
        identity: {
          requestedBy: task.userId,
          idempotencyKey: "stop-once",
          type: "thread.backgroundWork.stop",
          request: { threadId: task.thread.id },
          authoritySource: { kind: "mcp" },
          admit: async () => {
            throw new Error("disconnected");
          },
        },
      }),
    ).rejects.toThrow("disconnected");
    expect(await task.shown()).toEqual({ items: [server] });
  });

  it("names what ends with a computer: tasks at work and what tasks left running", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const task = await finishedTask(fixture, "running-on-main");
    const thread = (values: object) =>
      database.updateTable("threads").set(values).where("id", "=", task.thread.id).execute();
    const running = () => runningOnComputer(database, task.userId, task.environmentId);
    await task.list([server]);
    const { title } = task.thread;
    const left = { title, working: false, programs: ["npm run dev"] };
    expect(await running()).toEqual([left]);
    await thread({ status: "running" });
    expect(await running()).toEqual([{ ...left, working: true }]);
    await task.list([]);
    expect(await running()).toEqual([{ title, working: true, programs: [] }]);
    await thread({ status: "idle" });
    expect(await running()).toEqual([]);
    await task.list([server]);
    expect(await running()).toEqual([left]);
    expect(await runningOnComputer(database, createId("user"), task.environmentId)).toEqual([]);
    // What runs on another computer goes on.
    expect(await runningOnComputer(database, task.userId, createId("environment"))).toEqual([]);
  });

  it("lets left work go on only while its task may work on that computer", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const task = await finishedTask(fixture, "left-work-stands");
    await task.list([server]);
    const stands = (environmentId = task.environmentId) =>
      backgroundWorkStands(database, [environmentId], task.thread.id);
    const thread = (values: { doneAt?: Date | null; followsMainComputer?: boolean }) =>
      database.updateTable("threads").set(values).where("id", "=", task.thread.id).execute();
    expect(await stands()).toBe(true);
    // The task has moved to another computer.
    expect(await stands(createId("environment"))).toBe(false);
    // Whatever still runs after Done was not reached by the order to end it.
    await thread({ doneAt: new Date() });
    expect(await stands()).toBe(false);
    await thread({ doneAt: null });
    // While the main computer changes nobody can say, also not of a computer the task is not on.
    await thread({ followsMainComputer: true });
    expect(await stands(createId("environment"))).toBe(true);
    await thread({ followsMainComputer: false });
    await endUnfoundedBackgroundWork(database);
    expect(await task.shown()).toEqual({ items: [server] });
    // Its computer lists what was ordered to end, so it has not heard of that.
    await thread({ doneAt: new Date() });
    await endUnfoundedBackgroundWork(database);
    await thread({ doneAt: null });
    expect(await task.shown()).toEqual({ items: [server], stopping: true });
    expect(await stands()).toBe(false);
    await thread({ followsMainComputer: true });
    expect(await stands()).toBe(false);
  });

  it("ends nothing a task left running because a restore signs its agent out", async ({
    storeFixture: fixture,
  }) => {
    const { database, store } = fixture;
    const task = await finishedTask(fixture, "left-work-restored");
    const { connection } = await new AgentConnectionStore(database).createToken({
      userId: task.userId,
      connectionId: `mcn_${crypto.randomUUID()}`,
      label: "Left work agent",
      accessMode: "full-access",
      grant: { scope: "everything" },
      tokenHash: crypto.randomUUID(),
    });
    await database
      .updateTable("runs")
      .set({ connectionId: connection.id })
      .where("id", "=", task.run.id)
      .execute();
    await database
      .updateTable("runAttempts")
      .set({ terminalEvidenceAt: new Date() })
      .where("runId", "=", task.run.id)
      .execute();
    await task.list([server]);
    const now = new Date();
    await settleRestoredWork(database, now);
    await withDatabaseTransaction(database, (tx) => holdAfterRestore(tx, now));
    // The clean-up of the next start, before and after the computer is back.
    expect(await store.driveConnectionCleanups()).toMatchObject({ failures: [] });
    expect(await task.shown()).toEqual({ items: [server] });
    await task.list([server]);
    expect(await store.driveConnectionCleanups()).toMatchObject({ failures: [] });
    expect(await task.shown()).toEqual({ items: [server] });
  });

  it("ends all that a task left running as an agent that worked in it loses access", async ({
    storeFixture: fixture,
  }) => {
    const { database, store } = fixture;
    const task = await finishedTask(fixture, "left-work-agent");
    const agents = new AgentConnectionStore(database);
    const connect = async () =>
      (
        await agents.createToken({
          userId: task.userId,
          connectionId: `mcn_${crypto.randomUUID()}`,
          label: "Left work agent",
          accessMode: "full-access",
          grant: { scope: "everything" },
          tokenHash: crypto.randomUUID(),
        })
      ).connection;
    const works = (connectionId: string | null) =>
      database.updateTable("runs").set({ connectionId }).where("id", "=", task.run.id).execute();
    const ended = (terminalEvidenceAt: Date | null) =>
      database
        .updateTable("runAttempts")
        .set({ terminalEvidenceAt })
        .where("runId", "=", task.run.id)
        .execute();
    const madeBy = (originConnectionId: string | null) =>
      database
        .updateTable("threads")
        .set({ originConnectionId })
        .where("id", "=", task.thread.id)
        .execute();
    const lose = async (connectionId: string) => {
      await agents.revoke(task.userId, connectionId);
      expect(await store.driveConnectionCleanups()).toMatchObject({ failures: [] });
    };
    /** The agent reads as stopping until the computer says that all has ended. */
    const confirmed = async (connectionId: string, before = "stopping", after = "stopped") => {
      const reads = async () => {
        const [agent] = await agents.list(task.userId, {
          ids: [connectionId],
          includeRevoked: true,
        });
        const { cleanupCompletedAt } = await database
          .selectFrom("agentConnections")
          .select("cleanupCompletedAt")
          .where("id", "=", connectionId)
          .executeTakeFirstOrThrow();
        return [agent?.state, cleanupCompletedAt !== null];
      };
      expect(await reads()).toEqual([before, false]);
      await store.driveConnectionCleanups();
      expect(await reads()).toEqual([before, false]);
      await task.list([]);
      await store.driveConnectionCleanups();
      expect(await reads()).toEqual([after, true]);
    };
    const running = { items: [server] };
    const ending = { items: [server], stopping: true };

    await ended(new Date());
    // Only the person ever worked in it.
    await task.list([server]);
    await lose((await connect()).id);
    expect(await task.shown()).toEqual(running);

    // An agent worked in it before the person did. By the same order as the person's own Stop,
    // everything ends.
    const first = await connect();
    await works(first.id);
    await sql`insert into runs select (jsonb_populate_record(null::runs, to_jsonb(r) ||
      jsonb_build_object('id', ${createId("run")}::text, 'run_ordinal', r.run_ordinal + 100,
        'connection_id', null))).* from runs r where r.id = ${task.run.id}`.execute(database);
    // What runs now is told to end first. This comes after it, in the same pass.
    const before: unknown[] = [];
    await agents.revoke(task.userId, first.id);
    const pass = await store.driveConnectionCleanups({
      onCleanup: async () => void before.push(await task.shown()),
    });
    expect(pass).toMatchObject({ failures: [] });
    expect(before).toEqual([running]);
    expect(await task.shown()).toEqual(ending);
    expect(await backgroundWorkToStop(database, task.thread.id)).toEqual([
      { threadId: task.thread.id, environmentId: task.environmentId, through: 1 },
    ]);
    await confirmed(first.id);
    // The news of it can come after the list. Its Run may tell the task nothing, but the Home does.
    await task.report("Stopped.\n- npm run dev", false);
    expect((await task.told()).at(-1)).toMatchObject({
      cause: backgroundEndedCause,
      text: `${backgroundAgentLostText}\n- npm run dev`,
    });
    // What the person starts there afterwards is not that agent's any more.
    await task.list([server]);
    expect(await store.driveConnectionCleanups()).toMatchObject({ failures: [] });
    expect(await task.shown()).toEqual(running);

    // Its rights are lowered. What it starts with the lower ones goes on.
    const second = await connect();
    await works(second.id);
    const lower = await agents.update(task.userId, {
      connectionId: second.id,
      expectedRevision: second.grantRevision,
      accessMode: "approval-required",
    });
    expect(lower.narrowed).toBe(true);
    await store.driveConnectionCleanups();
    expect(await task.shown()).toEqual(ending);
    await confirmed(second.id, "active", "active");
    await task.list([server]);
    await store.driveConnectionCleanups();
    expect(await task.shown()).toEqual(running);

    // It made the task, and the person did all the work.
    await works(null);
    const third = await connect();
    await madeBy(third.id);
    await lose(third.id);
    expect(await task.shown()).toEqual(ending);
    await confirmed(third.id);
    await madeBy(null);

    // Nor is it if the person started it before the agent's end was worked through.
    const quick = await connect();
    await works(quick.id);
    await agents.revoke(task.userId, quick.id);
    await task.list([server]);
    await store.driveConnectionCleanups();
    expect(await task.shown()).toEqual(running);
    expect((await agents.list(task.userId, { ids: [quick.id], includeRevoked: true }))[0]).toEqual(
      expect.objectContaining({ state: "stopped" }),
    );
    await task.list([]);

    // Its Run was under way on a computer that is away. What the person's next one leaves meanwhile
    // is let alone, until that Run has ended and what it left is in the list as well.
    const fourth = await connect();
    await works(fourth.id);
    await ended(null);
    await lose(fourth.id);
    await task.list([server]);
    await store.driveConnectionCleanups();
    expect(await task.shown()).toEqual(running);
    await ended(new Date());
    await store.driveConnectionCleanups();
    expect(await task.shown()).toEqual(ending);
    // An agent that worked there too, and ended before any of this ran, stays as it is.
    await database
      .updateTable("runs")
      .set({ connectionId: first.id })
      .where("threadId", "=", task.thread.id)
      .where("id", "!=", task.run.id)
      .execute();
    await store.driveConnectionCleanups();
    const [earlier] = await agents.list(task.userId, { ids: [first.id], includeRevoked: true });
    expect(earlier?.state).toBe("stopped");
    await confirmed(fourth.id);

    // News of something else reaches the task as ever.
    await works(null);
    await task.report("A command gave no answer.", true);
    expect((await task.told()).at(-1)).toMatchObject({
      cause: backgroundWakeCause,
      text: "A command gave no answer.",
    });
  }, 90_000); // 20 s on a small machine when all is well

  it("keeps the person's Stop until the computer says it all ended", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const task = await finishedTask(fixture, "background-stop");
    const stop = () =>
      stopBackgroundWork(database, { requestedBy: task.userId, threadId: task.thread.id });
    await stop();
    expect(await backgroundWorkToStop(database)).toEqual([]);
    await task.list([server]);
    await stop();
    await stop();
    expect(await task.shown()).toEqual({ items: [server], stopping: true });
    const order = { threadId: task.thread.id, environmentId: task.environmentId };
    expect(await backgroundWorkToStop(database, task.thread.id)).toEqual([
      { ...order, through: 1 },
    ]);
    await task.report("The build finished.", true);
    expect(await task.told()).toEqual([]);
    await task.list([server, { ...server, id: "two" }]);
    expect(await backgroundWorkToStop(database)).toEqual([{ ...order, through: 2 }]);
    await task.list([]);
    expect(await backgroundWorkToStop(database)).toEqual([]);
    await task.list([server]);
    expect(await backgroundWorkToStop(database)).toEqual([]);
  });

  it("ends everything with Done, and takes no more news", async ({ storeFixture: fixture }) => {
    const { database } = fixture;
    const task = await finishedTask(fixture, "background-done");
    await task.list([server]);
    await task.done();
    expect(await backgroundWorkToStop(database)).toMatchObject([{ threadId: task.thread.id }]);
    await task.list([]);
    await task.report("The build finished.", true);
    expect(await task.told()).toEqual([]);
    // Listed by a reply that ended just as the task became Done.
    await task.list([server]);
    expect(await backgroundWorkToStop(database)).toMatchObject([{ threadId: task.thread.id }]);
  });

  it("never moves a task to Done by itself while something of it runs", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const task = await finishedTask(fixture, "background-quiet");
    await database
      .updateTable("personalSettings")
      .set({ quietTaskDays: 1 })
      .where("ownerId", "=", task.userId)
      .execute();
    await database
      .insertInto("threadVisits")
      .values({
        threadId: task.thread.id,
        userId: task.userId,
        lastVisitedAt: new Date(),
        updatedAt: new Date(),
      })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    const later = new Date(Date.now() + 30 * 24 * 3_600_000);
    expect(await threadIsQuiet(database, task.thread.id, later)).toBe(true);
    await task.list([server]);
    expect(await threadIsQuiet(database, task.thread.id, later)).toBe(false);
  });

  it("stores background work lists and reports that contain a lone surrogate", async ({
    storeFixture: fixture,
  }) => {
    const task = await finishedTask(fixture, "background-surrogate");
    await task.list([{ ...server, label: "serve \uD83D" }]);
    expect(await task.shown()).toEqual({ items: [{ ...server, label: "serve \uFFFD" }] });

    await task.report("build \uDE80 done", true);
    expect(await task.told()).toMatchObject([{ text: "build \uFFFD done" }]);
  });
});
