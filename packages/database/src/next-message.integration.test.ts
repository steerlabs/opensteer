import { createId, OpensteerError, type RunId } from "@opensteer/core";
import { expect } from "vitest";
import { jsonValue } from "./store-primitives.js";
import {
  describeStore,
  pendingEvent,
  testContinuationIdentity,
  type StoreFixture,
} from "./store.integration.test-support.js";

/**
 * A message can fail. The next one in its conversation must always reach the engine, with no manual
 * step, whatever became of the one before. Every way a Run can end early belongs in `endings`.
 */
async function openConversation(storeFixture: StoreFixture, name: string) {
  const { createRunFixture, database, enqueueHumanTrigger, store } = storeFixture;
  const task = await createRunFixture(name);
  const threadId = task.thread.id;
  let boot = `${name}-boot-1`;
  let sent = 0;

  const send = async (text: string) => {
    const admitted = await enqueueHumanTrigger({
      content: [{ text, type: "text" }],
      idempotencyKey: `${name}-${(sent += 1)}`,
      requestedBy: task.userId,
      threadId,
    });
    return {
      commandId: admitted.command.id,
      messageId: admitted.message.id,
      runId: admitted.run.id,
    };
  };
  const bind = (runId: RunId) =>
    store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: task.harnessInstance.id,
      leaseTokenHash: `${name}-lease`,
      runnerBootId: boot,
      runnerId: task.runnerId,
      runId,
      threadId,
    });
  type Binding = Awaited<ReturnType<typeof bind>>;
  const nameNativeSession = (runId: RunId, binding: Binding, reference: string) =>
    store.bindProviderSession({
      bindingGeneration: binding.bindingGeneration,
      harnessInstanceId: task.harnessInstance.id,
      providerSessionId: binding.providerSessionId,
      providerSessionReference: reference,
      runId,
      runnerBootId: boot,
      runnerId: task.runnerId,
      threadId,
    });
  const report = (
    runId: RunId,
    binding: Binding,
    ordinal: number,
    type: Parameters<typeof pendingEvent>[0]["type"],
    data: Record<string, unknown>,
  ) =>
    store.commitRunnerEvent({
      environmentId: task.environmentId,
      event: pendingEvent({
        bindingGeneration: binding.bindingGeneration,
        data,
        environmentId: task.environmentId,
        ordinal,
        runId,
        threadId,
        type,
      } as Parameters<typeof pendingEvent>[0]),
      runnerBootId: boot,
      runnerId: task.runnerId,
    });
  const answer = async (runId: RunId, binding: Binding) => {
    const { nextRunnerOrdinal: first } = await database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    await report(runId, binding, first, "run.started", { status: "running" });
    await report(runId, binding, first + 1, "assistant.message", {
      content: [{ text: "Done.", type: "text" }],
      messageId: createId("message"),
    });
    await report(runId, binding, first + 2, "run.completed", { status: "completed" });
  };

  /** Dispatches whatever the task has queued, as the Host does, until `runId` has been answered. */
  const deliver = async (runId: RunId) => {
    for (let turn = 0; turn < 4; turn += 1) {
      const pending = await database
        .selectFrom("commands")
        .select(["id", "runId"])
        .where("threadId", "=", threadId)
        .where("type", "=", "run.execute")
        .where("status", "=", "pending")
        .orderBy("createdAt")
        .limit(1)
        .executeTakeFirst();
      if (!pending?.runId) break;
      await store.claimCommand(pending.id, "test");
      const context = await store.loadRunDispatchContext(pending.id);
      const binding = await bind(pending.runId).catch(async (error: unknown) => {
        // The Host ends a resumed Run whose Runner cannot show that its earlier boot is gone.
        if (!(error instanceof OpensteerError) || error.reason !== "earlier-boots-not-contained")
          throw error;
        await store.failCommand(pending.id, error.message, "seed-input", "runner_restarted");
        return null;
      });
      if (!binding) continue;
      if (binding.providerSessionReference === null)
        await nameNativeSession(
          pending.runId,
          binding,
          `${name}-native-${binding.providerSessionId}`,
        );
      await store.succeedCommand(pending.id);
      await answer(pending.runId, binding);
      if (pending.runId === runId) return { binding, context };
    }
    return null;
  };

  return {
    ...task,
    answer,
    bind,
    database,
    deliver,
    nameNativeSession,
    report,
    /** `contained`: the new boot has shown that nothing of the earlier one still runs. */
    async restartRunner(contained: boolean) {
      boot = `${boot}+`;
      await database
        .updateTable("runners")
        .set({ capabilities: jsonValue(contained ? ["earlier-boots-contained-v1"] : []) })
        .where("id", "=", task.runnerId)
        .execute();
      return store.attachRunnerExecutions({
        dispatchingRunIds: [],
        executions: [],
        leaseExpiresAt: new Date(Date.now() + 60_000),
        runnerBootId: boot,
        runnerId: task.runnerId,
      });
    },
    send,
    store,
    threadId,
  };
}
type Conversation = Awaited<ReturnType<typeof openConversation>>;
type Sent = Awaited<ReturnType<Conversation["send"]>>;

const claimAndBind = async (task: Conversation, { commandId, runId }: Sent) => {
  await task.store.claimCommand(commandId, "test");
  return task.bind(runId);
};
const stop = (task: Conversation, { runId }: Sent) =>
  task.store.enqueueRunnerControl({
    idempotencyKey: `stop-${runId}`,
    requestedBy: task.userId,
    runId,
    threadId: task.threadId,
    type: "run.interrupt",
  });
const setActiveSession = (
  task: Conversation,
  values: { readonly active?: false; readonly providerSessionReference?: null },
) =>
  task.database
    .updateTable("providerSessions")
    .set(values)
    .where("threadId", "=", task.threadId)
    .where("active", "=", true)
    .execute();

const deliver = async (task: Conversation, { runId }: Sent) => {
  const delivered = await task.deliver(runId);
  if (!delivered) throw new Error("The message never reached the engine");
  return delivered;
};
/** Ends a message early. A Run that was lost mid-start may resume by itself; the Host lets it. */
const lose = async (task: Conversation, end: Ending["end"]) => {
  const lost = await task.send("Lost");
  await end(task, lost);
  const { status } = await task.database
    .selectFrom("runs")
    .select("status")
    .where("id", "=", lost.runId)
    .executeTakeFirstOrThrow();
  if (status === "queued") await task.deliver(lost.runId);
};

interface Ending {
  /** The engine's own conversation survives it. */
  readonly keepsSession: boolean;
  end(task: Conversation, message: Sent): Promise<unknown>;
}
/** Every way a message can end early. */
const endings: Record<string, Ending> = {
  "the Host fails before binding it": {
    keepsSession: true,
    async end(task, message) {
      await task.store.claimCommand(message.commandId, "test");
      await task.store.failCommand(message.commandId, "The AI engine could not be started.");
    },
  },
  "the Host fails after binding it": {
    keepsSession: true,
    async end(task, message) {
      await claimAndBind(task, message);
      await task.store.failCommand(message.commandId, "The AI engine could not be started.");
    },
  },
  "the Runner refuses it": {
    keepsSession: true,
    async end(task, message) {
      await claimAndBind(task, message);
      await task.store.failCommand(message.commandId, "Refused", undefined, undefined, {
        provenNotStarted: true,
      });
    },
  },
  "the Runner accepts it, then restarts": {
    keepsSession: true,
    async end(task, message) {
      await claimAndBind(task, message);
      await task.store.succeedCommand(message.commandId);
      await task.restartRunner(true);
    },
  },
  // What the earlier boot left may still be writing the engine's conversation, so it is left to it.
  "the Runner accepts it, then restarts unable to show that its engine is gone": {
    keepsSession: false,
    async end(task, message) {
      await claimAndBind(task, message);
      await task.store.succeedCommand(message.commandId);
      await task.restartRunner(false);
    },
  },
  "the person stops it, and its Runner restarts": {
    keepsSession: true,
    async end(task, message) {
      await claimAndBind(task, message);
      await task.store.succeedCommand(message.commandId);
      await stop(task, message);
      await task.restartRunner(true);
    },
  },
  "the person stops it, and its Runner restarts unable to show that its engine is gone": {
    keepsSession: false,
    async end(task, message) {
      await claimAndBind(task, message);
      await task.store.succeedCommand(message.commandId);
      await stop(task, message);
      await task.restartRunner(false);
    },
  },
  "the Runner goes silent before starting it": {
    keepsSession: true,
    async end(task, message) {
      await claimAndBind(task, message);
      await task.store.succeedCommand(message.commandId);
      await task.store.recoverRunsWithExpiredExecutionBindings(new Date(Date.now() + 120_000));
    },
  },
  "the engine opens its conversation, then fails before starting": {
    keepsSession: true,
    async end(task, message) {
      const binding = await claimAndBind(task, message);
      await task.store.succeedCommand(message.commandId);
      if (binding.providerSessionReference === null)
        await task.nameNativeSession(message.runId, binding, "opened-then-failed");
      await task.report(message.runId, binding, 0, "run.failed", {
        code: "harness_error",
        message: "The engine stopped.",
        retryable: false,
        status: "failed",
      });
    },
  },
  "the engine fails while answering": {
    keepsSession: true,
    async end(task, message) {
      const binding = await claimAndBind(task, message);
      await task.store.succeedCommand(message.commandId);
      if (binding.providerSessionReference === null)
        await task.nameNativeSession(message.runId, binding, "failed-while-answering");
      await task.report(message.runId, binding, 0, "run.started", { status: "running" });
      await task.report(message.runId, binding, 1, "run.failed", {
        code: "harness_error",
        message: "The engine stopped.",
        retryable: false,
        status: "failed",
      });
    },
  },
  "the engine starts without ever naming its conversation": {
    keepsSession: false,
    async end(task, message) {
      const binding = await claimAndBind(task, message);
      await task.store.succeedCommand(message.commandId);
      await setActiveSession(task, { providerSessionReference: null });
      await task.report(message.runId, binding, 0, "run.started", { status: "running" });
      await task.report(message.runId, binding, 1, "run.failed", {
        code: "harness_error",
        message: "The engine stopped.",
        retryable: false,
        status: "failed",
      });
    },
  },
  "the task is left with no session at all": {
    keepsSession: false,
    async end(task, message) {
      await claimAndBind(task, message);
      await task.store.failCommand(message.commandId, "The AI engine could not be started.");
      await setActiveSession(task, { active: false });
    },
  },
};

describeStore("The next message", (it) => {
  it.for(Object.keys(endings))(
    "runs after %s, on a task's first message",
    async (name, { storeFixture }) => {
      const task = await openConversation(storeFixture, "first");
      await lose(task, endings[name]!.end);

      const next = await task.send("Second");
      const { context } = await deliver(task, next);

      expect(context.inputs.map(({ id }) => id)).toEqual([next.messageId]);
    },
  );

  it.for(Object.entries(endings))(
    "runs after %s, in an established conversation",
    async ([, { end, keepsSession }], { storeFixture }) => {
      const task = await openConversation(storeFixture, "established");
      const answered = await task.send("Remember the number 7");
      const before = (await deliver(task, answered)).binding;

      await lose(task, end);
      const next = await task.send("Which number?");
      const { binding, context } = await deliver(task, next);

      // The new message alone: the lost one is never sent a second time behind the person's back.
      expect(context.inputs.map(({ id }) => id)).toEqual([next.messageId]);
      if (keepsSession) {
        expect(binding.providerSessionId).toBe(before.providerSessionId);
        expect(binding.providerSessionReference).toBe(
          `established-native-${before.providerSessionId}`,
        );
        expect(context.initialContext).toBeNull();
      } else {
        // A new session, which starts knowing the conversation.
        expect(binding.providerSessionId).not.toBe(before.providerSessionId);
        expect(binding.providerSessionReference).toBeNull();
        expect(context.initialContext?.messages.map(({ id }) => id)).toContain(answered.messageId);
      }
    },
  );

  it("keeps the session a new task opened when nothing ever used it", async ({ storeFixture }) => {
    const task = await openConversation(storeFixture, "unused");
    const message = await task.send("First");
    const opened = await task.database
      .selectFrom("runs")
      .select("providerSessionId")
      .where("id", "=", message.runId)
      .executeTakeFirstOrThrow();
    const { binding } = await deliver(task, message);
    expect(binding.providerSessionId).toBe(opened.providerSessionId);
  });

  it("runs however many before it failed", async ({ storeFixture }) => {
    const task = await openConversation(storeFixture, "streak");
    for (let failure = 0; failure < 3; failure += 1)
      await lose(task, endings["the Host fails after binding it"]!.end);

    const next = await task.send("Next");
    const { context } = await deliver(task, next);
    expect(context.inputs.map(({ id }) => id)).toEqual([next.messageId]);
  });
});
