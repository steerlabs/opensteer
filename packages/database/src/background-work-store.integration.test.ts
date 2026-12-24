import {
  backgroundEndedCause,
  backgroundWakeCause,
  ContentPartSchema,
  createId,
} from "@opensteer/core";
import type { BackgroundWorkItem } from "@opensteer/protocol";
import { expect } from "vitest";
import {
  backgroundWorkToStop,
  endLostBackgroundWork,
  recordBackgroundReport,
  recordBackgroundWork,
  stopBackgroundWork,
} from "./background-work-store.js";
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
});
