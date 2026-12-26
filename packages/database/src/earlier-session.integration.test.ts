import {
  createId,
  MessageContentSchema,
  SequenceSchema,
  type HarnessInstanceId,
} from "@opensteer/core";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { expect } from "vitest";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import {
  describeStore,
  pendingEvent,
  testModelSelection,
  testReadyHarnessCatalog,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { changeTaskHistory } from "./task-history.js";

/** A task with two accounts it can use, each its own sign-in, and one turn on either. */
async function twoAccounts(f: StoreFixture) {
  const task = await f.createRunFixture("return");
  const { environmentId, runnerId, threadId, userId } = task;
  const other = await f.store.createHarnessInstance({
    config: {},
    driverKind: task.harnessInstance.driverKind,
    environmentId,
    name: "Other",
    stateKind: "isolated",
  });
  await f.store.recordHarnessCatalogs({
    environmentId,
    catalogs: [
      HarnessInstanceCatalogSchema.parse({
        ...testReadyHarnessCatalog(other.id),
        continuationIdentity: {
          driverKind: other.driverKind,
          continuationKey: `runner:v1:${"B".repeat(43)}`,
        },
      }),
    ],
    expectedRevisions: new Map([[other.id, other.runtimeRevision]]),
  });
  const turn = async (
    harnessInstanceId: HarnessInstanceId,
    text: string,
    options: { readonly freshContext?: true } = {},
  ) => {
    const sent = await f.store.enqueueThreadInput({
      threadId,
      requestedBy: userId,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text }],
      idempotencyKey: text,
      execution: { harnessInstanceId, modelSelection: testModelSelection },
      ...options,
    });
    const started = await startPersonalQueuedRunFixture(f.store, sent.run!.id);
    const event = {
      environmentId,
      threadId,
      runId: started.runId,
      bindingGeneration: started.bindingGeneration,
    };
    const commit = (value: Parameters<typeof pendingEvent>[0]) =>
      f.store.commitRunnerEvent({
        environmentId,
        runnerId,
        runnerBootId: started.runnerBootId,
        event: pendingEvent(value),
      });
    await commit({
      ...event,
      ordinal: 1,
      type: "assistant.message",
      data: { messageId: createId("message"), content: [{ type: "text", text: `${text}!` }] },
    });
    await commit({ ...event, ordinal: 2, type: "run.completed", data: { status: "completed" } });
    const { initialContext, providerSessionId } = await f.database
      .selectFrom("runs")
      .select(["initialContext", "providerSessionId"])
      .where("id", "=", started.runId)
      .executeTakeFirstOrThrow();
    const ids = initialContext?.messageIds ?? [];
    const read = ids.length
      ? await f.database
          .selectFrom("messages")
          .select("content")
          .where("id", "in", ids)
          .orderBy("sequence")
          .execute()
      : [];
    return {
      session: providerSessionId,
      told: read.flatMap(({ content }) =>
        MessageContentSchema.parse(content).flatMap((part) =>
          part.type === "text" ? [part.text] : [],
        ),
      ),
    };
  };
  return { task, first: task.harnessInstance.id, second: other.id, turn };
}

describeStore("a task that comes back to an earlier AI", (it) => {
  it("goes on in that AI's own session, told only what it missed", async ({ storeFixture: f }) => {
    const { first, second, turn } = await twoAccounts(f);
    const one = await turn(first, "one");
    const two = await turn(second, "two");
    expect(two).toMatchObject({ told: ["one", "one!"] });
    expect(two.session).not.toBe(one.session);
    expect(await turn(second, "three")).toEqual({ session: two.session, told: [] });
    expect(await turn(first, "four")).toEqual({
      session: one.session,
      told: ["two", "two!", "three", "three!"],
    });
    expect(await turn(first, "five")).toEqual({ session: one.session, told: [] });
    expect(await turn(second, "six")).toEqual({
      session: two.session,
      told: ["four", "four!", "five", "five!"],
    });
    // Its catalog is gone for a moment while the account is looked at again.
    await f.database.deleteFrom("harnessCatalogs").where("harnessInstanceId", "=", first).execute();
    expect(await turn(first, "seven")).toEqual({ session: one.session, told: ["six", "six!"] });
  });
  it("counts a waiting message for the account picked with it, not for the task's", async ({
    storeFixture: f,
  }) => {
    const { first, second, task } = await twoAccounts(f);
    const { environmentId, runnerId, threadId, userId: requestedBy } = task;
    const send = (text: string, harnessInstanceId: HarnessInstanceId) =>
      f.store.enqueueThreadInput({
        threadId,
        requestedBy,
        source: { kind: "human" },
        policy: "queue",
        content: [{ type: "text", text }],
        idempotencyKey: text,
        execution: { harnessInstanceId, modelSelection: testModelSelection },
      });
    const { run } = await send("one", first);
    const started = await startPersonalQueuedRunFixture(f.store, run!.id);
    await send("two", second);
    await f.store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: started.runnerBootId,
      event: pendingEvent({
        environmentId,
        threadId,
        runId: started.runId,
        bindingGeneration: started.bindingGeneration,
        ordinal: 1,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });
    // It has its own Run now, which nobody took up yet. The task itself is still on the first.
    const waiting = (await f.store.listPendingCommands()).find(
      (command) => command.threadId === threadId && command.type === "run.execute",
    )!;
    expect(waiting.runHarnessInstanceId).toBe(second);
    await expect(
      f.store.updateHarnessInstance({ id: second, enabled: false }),
    ).rejects.toMatchObject({ code: "conflict" });
    await f.store.updateHarnessInstance({ id: first, enabled: false });
    const { run: went } = await startPersonalQueuedRunFixture(f.store, waiting.runId!);
    expect(went.harnessInstanceId).toBe(second);
  });
  it("never brings back what a clear left behind", async ({ storeFixture: f }) => {
    const { first, second, turn } = await twoAccounts(f);
    const one = await turn(first, "one");
    await turn(second, "two");
    await turn(second, "three", { freshContext: true });
    const four = await turn(first, "four");
    expect(four.session).not.toBe(one.session);
    expect(four.told).toEqual(["three", "three!"]);
  });
  it("never brings back what a clear left behind, whatever order the messages were sent in", async ({
    storeFixture: f,
  }) => {
    const { first, second, task, turn } = await twoAccounts(f);
    const { threadId, userId: requestedBy } = task;
    const busy = await f.store.enqueueThreadInput({
      threadId,
      requestedBy,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text: "busy" }],
      idempotencyKey: "busy",
      execution: { harnessInstanceId: second, modelSelection: testModelSelection },
    });
    const started = await startPersonalQueuedRunFixture(f.store, busy.run!.id);
    // The clear is sent first, and the message after it is moved in front.
    const wait = (text: string, freshContext?: true) =>
      f.store.enqueueThreadInput({
        threadId,
        requestedBy,
        source: { kind: "human" },
        policy: "queue",
        content: [{ type: "text", text }],
        idempotencyKey: text,
        execution: {
          harnessInstanceId: freshContext ? second : first,
          modelSelection: testModelSelection,
        },
        ...(freshContext ? { freshContext } : {}),
      });
    const clear = await wait("clear", true);
    const before = await wait("before");
    await f.store.moveThreadInput({
      threadId,
      requestedBy,
      messageId: before.message.id,
      beforeMessageId: clear.message.id,
      idempotencyKey: "move",
    });
    const finish = (run: Pick<typeof started, "runId" | "bindingGeneration">) =>
      f.store.commitRunnerEvent({
        environmentId: task.environmentId,
        runnerId: task.runnerId,
        runnerBootId: started.runnerBootId,
        event: pendingEvent({
          environmentId: task.environmentId,
          threadId,
          runId: run.runId,
          bindingGeneration: run.bindingGeneration,
          ordinal: 1,
          type: "run.completed",
          data: { status: "completed" },
        }),
      });
    const next = async () => {
      const { id } = await f.database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", threadId)
        .where("status", "=", "queued")
        .executeTakeFirstOrThrow();
      return startPersonalQueuedRunFixture(f.store, id);
    };
    await finish(started);
    const early = await next();
    expect(early.run.harnessInstanceId).toBe(first);
    await finish(early);
    const cleared = await next();
    expect(cleared.run.harnessInstanceId).toBe(second);
    await finish(cleared);
    const after = await turn(first, "after");
    expect(after.session).not.toBe(early.run.providerSessionId);
    expect(after.told).toEqual(["clear"]);
  });
  it("never brings back what a rewind took out", async ({ storeFixture: f }) => {
    const { first, second, task, turn } = await twoAccounts(f);
    const one = await turn(first, "one");
    const two = await turn(second, "two");
    const three = await turn(first, "three");
    expect(three.session).toBe(one.session);
    const { id: messageId } = await f.database
      .selectFrom("runs")
      .innerJoin("messages", "messages.id", "runs.seedInputId")
      .select("messages.id")
      .where("runs.providerSessionId", "=", two.session)
      .executeTakeFirstOrThrow();
    const { revision } = await f.database
      .selectFrom("threads")
      .select("revision")
      .where("id", "=", task.threadId)
      .executeTakeFirstOrThrow();
    await changeTaskHistory(f.database, task.userId, {
      type: "thread.rewind",
      threadId: task.threadId,
      messageId,
      expectedRevision: SequenceSchema.parse(revision),
      idempotencyKey: "rewind",
    });
    const again = await turn(second, "again");
    const back = await turn(first, "back");
    expect(again.told).toEqual(["one", "one!"]);
    expect(back.session).not.toBe(one.session);
    expect(back.told).toEqual(["one", "one!", "again", "again!"]);
  });
});
