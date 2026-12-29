import {
  createId,
  harnessSessionBrokenFailureCode,
  messageContentMaxSerializedBytes,
} from "@opensteer/core";
import { expect } from "vitest";
import { jsonValue, threadPathLinks } from "./store-primitives.js";
import { migrationProvider } from "./migrations.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { recoverLostRunTransaction } from "./run-recovery.js";
import {
  describeStore,
  pendingEvent,
  testContinuationIdentity,
} from "./store.integration.test-support.js";

describeStore("Broken provider session recovery", (it) => {
  it("rotates the active provider session on harness_session_broken so the next run starts fresh with portable context", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { userId, thread, runnerId, environmentId } = await createRunFixture("session-broken");
    const firstTurn = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "Build the extension" }],
      idempotencyKey: "session-broken-turn-1",
    });
    await store.claimCommand(firstTurn.command.id, "recovery-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: thread.harnessInstanceId,
      leaseTokenHash: "broken-lease-1",
      runnerBootId: "broken-boot-1",
      runnerId,
      runId: firstTurn.run.id,
      threadId: thread.id,
    });
    await store.bindProviderSession({
      bindingGeneration: binding.bindingGeneration,
      harnessInstanceId: thread.harnessInstanceId,
      providerSessionId: binding.providerSessionId,
      providerSessionReference: "native-antigravity-session-1",
      runId: firstTurn.run.id,
      runnerBootId: "broken-boot-1",
      runnerId,
      threadId: thread.id,
    });
    const base = {
      bindingGeneration: binding.bindingGeneration,
      environmentId,
      runId: firstTurn.run.id,
      threadId: thread.id,
    };
    const commit = (
      ordinal: number,
      type: Parameters<typeof pendingEvent>[0]["type"],
      data: Record<string, unknown>,
    ) =>
      store.commitRunnerEvent({
        environmentId,
        runnerId,
        runnerBootId: "broken-boot-1",
        event: pendingEvent({ ...base, ordinal, type, data } as Parameters<typeof pendingEvent>[0]),
      });

    await commit(0, "run.started", { status: "running" });
    await commit(1, "assistant.message", {
      content: [{ text: "Started analyzing the extension.", type: "text" }],
      messageId: createId("message"),
    });
    await commit(2, "run.failed", {
      code: harnessSessionBrokenFailureCode,
      message: "Antigravity's saved conversation can no longer be sent to the model.",
      retryable: true,
      status: "failed",
    });

    const sessions = await database
      .selectFrom("providerSessions")
      .selectAll()
      .where("threadId", "=", thread.id)
      .orderBy("createdAt", "asc")
      .execute();
    expect(sessions).toHaveLength(2);
    const [retired, replacement] = sessions;
    expect(retired).toMatchObject({
      active: false,
      id: binding.providerSessionId,
      providerSessionReference: "native-antigravity-session-1",
      status: "broken",
    });
    expect(replacement).toMatchObject({
      active: true,
      harnessInstanceId: retired!.harnessInstanceId,
      providerSessionReference: null,
      status: "starting",
    });

    const secondTurn = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "please continue" }],
      idempotencyKey: "session-broken-turn-2",
    });
    expect(secondTurn.run.providerSessionId).toBe(replacement!.id);
    await store.claimCommand(secondTurn.command.id, "recovery-dispatcher");

    const nextRun = await database
      .selectFrom("runs")
      .select(["initialContext", "providerSessionId"])
      .where("id", "=", secondTurn.run.id)
      .executeTakeFirstOrThrow();
    expect(nextRun.providerSessionId).toBe(replacement!.id);
    expect(nextRun.initialContext).toMatchObject({
      messageIds: expect.arrayContaining([firstTurn.message.id]),
    });
  });

  it("assigns an already-waiting follow-up run to the replacement provider session with portable context", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { userId, thread, runnerId, environmentId } =
      await createRunFixture("session-broken-queued");
    const firstTurn = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "Start work" }],
      idempotencyKey: "session-broken-queued-1",
    });
    await store.claimCommand(firstTurn.command.id, "recovery-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: thread.harnessInstanceId,
      leaseTokenHash: "broken-queued-lease-1",
      runnerBootId: "broken-queued-boot-1",
      runnerId,
      runId: firstTurn.run.id,
      threadId: thread.id,
    });
    await store.bindProviderSession({
      bindingGeneration: binding.bindingGeneration,
      harnessInstanceId: thread.harnessInstanceId,
      providerSessionId: binding.providerSessionId,
      providerSessionReference: "native-antigravity-session-queued",
      runId: firstTurn.run.id,
      runnerBootId: "broken-queued-boot-1",
      runnerId,
      threadId: thread.id,
    });
    const base = {
      bindingGeneration: binding.bindingGeneration,
      environmentId,
      runId: firstTurn.run.id,
      threadId: thread.id,
    };
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "broken-queued-boot-1",
      event: pendingEvent({
        ...base,
        ordinal: 0,
        type: "run.started",
        data: { status: "running" },
      }),
    });
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "broken-queued-boot-1",
      event: pendingEvent({
        ...base,
        ordinal: 1,
        type: "assistant.message",
        data: {
          content: [{ text: "Halfway through.", type: "text" }],
          messageId: createId("message"),
        },
      }),
    });

    // Enqueue a follow-up message while Run 1 is still active.
    await store.enqueueThreadInput({
      content: [{ text: "queued follow-up", type: "text" }],
      idempotencyKey: "session-broken-queued-followup",
      policy: "queue",
      requestedBy: userId,
      source: { kind: "human" },
      threadId: thread.id,
    });

    // Fail Run 1 with harness_session_broken; finalizeRunOutcome rotates the session AND ensures the queued Run.
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "broken-queued-boot-1",
      event: pendingEvent({
        ...base,
        ordinal: 2,
        type: "run.failed",
        data: {
          code: harnessSessionBrokenFailureCode,
          message: "Saved conversation is corrupted.",
          retryable: true,
          status: "failed",
        },
      }),
    });

    const replacement = await database
      .selectFrom("providerSessions")
      .selectAll()
      .where("threadId", "=", thread.id)
      .where("active", "=", true)
      .executeTakeFirstOrThrow();
    expect(replacement.id).not.toBe(binding.providerSessionId);
    expect(replacement.providerSessionReference).toBeNull();

    const queuedRun = await database
      .selectFrom("runs")
      .selectAll()
      .where("threadId", "=", thread.id)
      .where("status", "=", "queued")
      .executeTakeFirstOrThrow();
    expect(queuedRun.providerSessionId).toBe(replacement.id);
    const queuedCommand = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", queuedRun.id)
      .executeTakeFirstOrThrow();
    await store.claimCommand(queuedCommand.id, "recovery-dispatcher");

    const claimedQueuedRun = await database
      .selectFrom("runs")
      .select(["initialContext", "providerSessionId"])
      .where("id", "=", queuedRun.id)
      .executeTakeFirstOrThrow();
    expect(claimedQueuedRun.providerSessionId).toBe(replacement.id);
    expect(claimedQueuedRun.initialContext).toMatchObject({
      messageIds: expect.arrayContaining([firstTurn.message.id]),
    });
  });

  it("keeps the active provider session on ordinary harness_error failures", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { userId, thread, runnerId, environmentId } = await createRunFixture("session-kept");
    const firstTurn = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "Do something" }],
      idempotencyKey: "session-kept-turn-1",
    });
    await store.claimCommand(firstTurn.command.id, "kept-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: thread.harnessInstanceId,
      leaseTokenHash: "kept-lease-1",
      runnerBootId: "kept-boot-1",
      runnerId,
      runId: firstTurn.run.id,
      threadId: thread.id,
    });
    await store.bindProviderSession({
      bindingGeneration: binding.bindingGeneration,
      harnessInstanceId: thread.harnessInstanceId,
      providerSessionId: binding.providerSessionId,
      providerSessionReference: "native-antigravity-session-2",
      runId: firstTurn.run.id,
      runnerBootId: "kept-boot-1",
      runnerId,
      threadId: thread.id,
    });
    const base = {
      bindingGeneration: binding.bindingGeneration,
      environmentId,
      runId: firstTurn.run.id,
      threadId: thread.id,
    };
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "kept-boot-1",
      event: pendingEvent({
        ...base,
        ordinal: 0,
        type: "run.started",
        data: { status: "running" },
      }),
    });
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "kept-boot-1",
      event: pendingEvent({
        ...base,
        ordinal: 1,
        type: "run.failed",
        data: {
          code: "harness_error",
          message: "Transient network timeout",
          retryable: true,
          status: "failed",
        },
      }),
    });

    const sessions = await database
      .selectFrom("providerSessions")
      .selectAll()
      .where("threadId", "=", thread.id)
      .execute();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      active: true,
      id: binding.providerSessionId,
      providerSessionReference: "native-antigravity-session-2",
      status: "broken",
    });
  });

  it("preserves personLineage=false on the replacement provider session after broken-session rotation (T3)", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { userId, thread, runnerId, environmentId } =
      await createRunFixture("session-broken-lineage");
    const firstTurn = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "Connection-lineaged task" }],
      idempotencyKey: "session-broken-lineage-turn-1",
    });
    await store.claimCommand(firstTurn.command.id, "lineage-recovery-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: thread.harnessInstanceId,
      leaseTokenHash: "broken-lineage-lease-1",
      runnerBootId: "broken-lineage-boot-1",
      runnerId,
      runId: firstTurn.run.id,
      threadId: thread.id,
    });
    await database
      .updateTable("providerSessions")
      .set({ personLineage: false })
      .where("id", "=", binding.providerSessionId)
      .execute();
    await store.bindProviderSession({
      bindingGeneration: binding.bindingGeneration,
      harnessInstanceId: thread.harnessInstanceId,
      providerSessionId: binding.providerSessionId,
      providerSessionReference: "native-session-non-person",
      runId: firstTurn.run.id,
      runnerBootId: "broken-lineage-boot-1",
      runnerId,
      threadId: thread.id,
    });
    const base = {
      bindingGeneration: binding.bindingGeneration,
      environmentId,
      runId: firstTurn.run.id,
      threadId: thread.id,
    };
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "broken-lineage-boot-1",
      event: pendingEvent({
        ...base,
        ordinal: 0,
        type: "run.started",
        data: { status: "running" },
      }),
    });
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "broken-lineage-boot-1",
      event: pendingEvent({
        ...base,
        ordinal: 1,
        type: "run.failed",
        data: {
          code: harnessSessionBrokenFailureCode,
          message: "Saved conversation is corrupted",
          retryable: true,
          status: "failed",
        },
      }),
    });

    const sessions = await database
      .selectFrom("providerSessions")
      .select(["id", "active", "status", "personLineage", "personalContext"])
      .where("threadId", "=", thread.id)
      .orderBy("createdAt", "asc")
      .execute();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({
      active: false,
      id: binding.providerSessionId,
      personLineage: false,
      status: "broken",
    });
    expect(sessions[1]).toMatchObject({
      active: true,
      personLineage: false,
      status: "starting",
    });
  });

  it("transparently recovers a pre-start harness_session_broken failure on a fresh session with portable context, capped at one recovery", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { userId, thread, runnerId, environmentId } = await createRunFixture(
      "prestart-session-recovery",
    );

    // Turn 1 establishes a native provider session and completes cleanly.
    const turn1 = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "Analyze the LinkedIn monitor" }],
      idempotencyKey: "prestart-recovery-turn-1",
    });
    await store.claimCommand(turn1.command.id, "dispatcher-1");
    const binding1 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: thread.harnessInstanceId,
      leaseTokenHash: "prestart-lease-1",
      runnerBootId: "prestart-boot-1",
      runnerId,
      runId: turn1.run.id,
      threadId: thread.id,
    });
    await store.bindProviderSession({
      bindingGeneration: binding1.bindingGeneration,
      harnessInstanceId: thread.harnessInstanceId,
      providerSessionId: binding1.providerSessionId,
      providerSessionReference: "codex-thread-missing-rollout",
      runId: turn1.run.id,
      runnerBootId: "prestart-boot-1",
      runnerId,
      threadId: thread.id,
    });
    const base1 = {
      bindingGeneration: binding1.bindingGeneration,
      environmentId,
      runId: turn1.run.id,
      threadId: thread.id,
    };
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "prestart-boot-1",
      event: pendingEvent({
        ...base1,
        ordinal: 0,
        type: "run.started",
        data: { status: "running" },
      }),
    });
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "prestart-boot-1",
      event: pendingEvent({
        ...base1,
        ordinal: 1,
        type: "assistant.message",
        data: {
          content: [{ text: "Monitor looks healthy.", type: "text" }],
          messageId: createId("message"),
        },
      }),
    });
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "prestart-boot-1",
      event: pendingEvent({
        ...base1,
        ordinal: 2,
        type: "run.completed",
        data: { status: "completed" },
      }),
    });

    // Turn 2 tries to resume the old session, but fails BEFORE run.started with harness_session_broken.
    const turn2 = await enqueueHumanTrigger({
      threadId: thread.id,
      requestedBy: userId,
      content: [{ type: "text", text: "continue please" }],
      idempotencyKey: "prestart-recovery-turn-2",
    });
    await store.claimCommand(turn2.command.id, "dispatcher-1");
    const binding2Attempt1 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: thread.harnessInstanceId,
      leaseTokenHash: "prestart-lease-2a",
      runnerBootId: "prestart-boot-1",
      runnerId,
      runId: turn2.run.id,
      threadId: thread.id,
    });
    expect(binding2Attempt1.providerSessionReference).toBe("codex-thread-missing-rollout");
    // A handoff recorded at claim must survive a retry with a new budget.
    const handoff = { kind: "handoff", from: "claude", to: "codex" } as const;
    await database
      .updateTable("runs")
      .set({
        reportContext: jsonValue({
          executionChange: handoff,
          messageIds: [],
          omittedCount: 0,
          throughSequence: null,
        }),
      })
      .where("id", "=", turn2.run.id)
      .execute();

    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "prestart-boot-1",
      event: pendingEvent({
        bindingGeneration: binding2Attempt1.bindingGeneration,
        environmentId,
        ordinal: 0,
        runId: turn2.run.id,
        threadId: thread.id,
        type: "run.failed",
        data: {
          code: harnessSessionBrokenFailureCode,
          message: "Codex app-server thread/resume failed: no rollout found",
          retryable: true,
          status: "failed",
        },
      }),
    });

    // The Run stayed alive (re-queued on a fresh session), user input was NOT cancelled,
    // and portable initialContext was attached for Attempt 2.
    const sessions = await database
      .selectFrom("providerSessions")
      .selectAll()
      .where("threadId", "=", thread.id)
      .orderBy("createdAt", "asc")
      .execute();
    expect(sessions).toHaveLength(2);
    const [retired, replacement] = sessions;
    expect(retired).toMatchObject({
      active: false,
      id: binding1.providerSessionId,
      providerSessionReference: "codex-thread-missing-rollout",
      status: "broken",
    });
    expect(replacement).toMatchObject({
      active: true,
      harnessInstanceId: retired!.harnessInstanceId,
      providerSessionReference: null,
      status: "starting",
    });

    const recoveredRun = await database
      .selectFrom("runs")
      .select([
        "status",
        "providerSessionId",
        "initialContext",
        "bindingGeneration",
        "reportContext",
      ])
      .where("id", "=", turn2.run.id)
      .executeTakeFirstOrThrow();
    expect(recoveredRun).toMatchObject({
      bindingGeneration: null,
      providerSessionId: replacement!.id,
      status: "queued",
    });
    expect(recoveredRun.reportContext?.executionChange).toEqual(handoff);
    expect(recoveredRun.initialContext).toMatchObject({
      messageIds: expect.arrayContaining([turn1.message.id]),
    });

    const turn2Input = await database
      .selectFrom("threadInputs")
      .select(["state", "cancelReason", "runId"])
      .where("messageId", "=", turn2.message.id)
      .executeTakeFirstOrThrow();
    expect(turn2Input).toEqual({
      cancelReason: null,
      runId: turn2.run.id,
      state: "claimed",
    });

    const attempts = await database
      .selectFrom("runAttempts")
      .select(["ordinal", "reason", "status", "outcome"])
      .where("runId", "=", turn2.run.id)
      .orderBy("ordinal", "asc")
      .execute();
    expect(attempts).toEqual([
      { ordinal: 1, outcome: "failed", reason: "initial", status: "superseded" },
      { ordinal: 2, outcome: null, reason: "recovery", status: "current" },
    ]);

    // Dispatcher claims Attempt 2's replacement execute command and acquires a strictly higher generation.
    const recoveryCommand = await database
      .selectFrom("commands")
      .selectAll()
      .where("runId", "=", turn2.run.id)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(recoveryCommand.id, "dispatcher-2");
    const dispatchContext = await store.loadRunDispatchContext(recoveryCommand.id);
    expect(dispatchContext.firstOrdinal).toBe(1);
    expect(dispatchContext.initialContext?.messages.map((m) => m.id)).toContain(turn1.message.id);
    expect(dispatchContext.inputs.map((m) => m.id)).toContain(turn2.message.id);

    const binding2Attempt2 = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: thread.harnessInstanceId,
      leaseTokenHash: "prestart-lease-2b",
      runnerBootId: "prestart-boot-2",
      runnerId,
      runId: turn2.run.id,
      threadId: thread.id,
    });
    expect(binding2Attempt2.providerSessionId).toBe(replacement!.id);
    expect(binding2Attempt2.providerSessionReference).toBeNull();
    expect(binding2Attempt2.bindingGeneration).toBeGreaterThan(binding2Attempt1.bindingGeneration);

    // If Attempt 2 ALSO fails pre-start with harness_session_broken, it must NOT loop.
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "prestart-boot-2",
      event: pendingEvent({
        bindingGeneration: binding2Attempt2.bindingGeneration,
        environmentId,
        ordinal: 1,
        runId: turn2.run.id,
        threadId: thread.id,
        type: "run.failed",
        data: {
          code: harnessSessionBrokenFailureCode,
          message: "Fresh session also failed",
          retryable: true,
          status: "failed",
        },
      }),
    });

    const terminalRun = await database
      .selectFrom("runs")
      .select(["status"])
      .where("id", "=", turn2.run.id)
      .executeTakeFirstOrThrow();
    expect(terminalRun.status).toBe("failed");
  });

  it("starts anew with the lost message where a power loss took the conversation as well, once", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { userId, thread, runnerId, environmentId } = await createRunFixture("power-loss");
    await database
      .updateTable("runners")
      .set({ capabilities: jsonValue(["earlier-boots-contained-v1"]) })
      .where("id", "=", runnerId)
      .execute();
    const send = (text: string) =>
      enqueueHumanTrigger({
        threadId: thread.id,
        requestedBy: userId,
        content: [{ type: "text", text }],
        idempotencyKey: `power-loss-${text}`,
      });
    let turn = await send("Who is Alex?");
    /** Claims the Run's waiting command, as its computer would on this boot. */
    const attempt = async (boot: string) => {
      const command = await database
        .selectFrom("commands")
        .select("id")
        .where("runId", "=", turn.run.id)
        .where("type", "=", "run.execute")
        .where("status", "=", "pending")
        .executeTakeFirstOrThrow();
      await store.claimCommand(command.id, boot);
      const { firstOrdinal, initialContext, inputs } = await store.loadRunDispatchContext(
        command.id,
      );
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: thread.harnessInstanceId,
        leaseTokenHash: boot,
        runnerBootId: boot,
        runnerId,
        runId: turn.run.id,
        threadId: thread.id,
      });
      let ordinal = firstOrdinal;
      const report = (type: string, data: object) =>
        store.commitRunnerEvent({
          environmentId,
          runnerId,
          runnerBootId: boot,
          event: pendingEvent({
            bindingGeneration: binding.bindingGeneration,
            environmentId,
            ordinal: ordinal++,
            runId: turn.run.id,
            threadId: thread.id,
            type,
            data,
          } as never),
        });
      return {
        ...binding,
        initialContext,
        inputs: JSON.stringify(inputs),
        report,
        missing: () =>
          report("run.failed", {
            code: harnessSessionBrokenFailureCode,
            message: "Claude Code could not find this conversation to resume.",
            retryable: true,
            status: "failed",
          }),
        say: async (text: string) => {
          const messageId = createId("message");
          await report("assistant.message", { content: [{ text, type: "text" }], messageId });
          return messageId;
        },
      };
    };
    const run = () =>
      database
        .selectFrom("runs")
        .select(["status", "providerSessionId"])
        .where("id", "=", turn.run.id)
        .executeTakeFirstOrThrow();
    const lose = () =>
      commitPersonalMutation(database, (tx) =>
        recoverLostRunTransaction(tx, {
          failure: {
            code: "runner_restarted",
            message: "The Runner restarted before the Run reached a terminal event",
            retryable: false,
            status: "failed",
          },
          links: threadPathLinks,
          mayStillRun: false,
          now: new Date(),
          runId: turn.run.id,
        }),
      );

    // Handed to a computer that was already dead: nothing had begun, and it begins once more.
    await attempt("dead-on-arrival");
    await lose();
    expect(await run()).toMatchObject({ status: "queued" });
    const first = await attempt("first");
    expect(first.inputs).toMatch(/heard nothing from you.*Who is Alex/u);
    await store.bindProviderSession({
      bindingGeneration: first.bindingGeneration,
      harnessInstanceId: thread.harnessInstanceId,
      providerSessionId: first.providerSessionId,
      providerSessionReference: "written-nowhere",
      runId: turn.run.id,
      runnerBootId: "first",
      runnerId,
      threadId: thread.id,
    });
    await first.report("run.started", { status: "running" });
    await first.say("Alex is a customer.");
    const withdrawn = await first.say("Alex is nobody.");
    await first.report("run.completed", { status: "completed" });
    await database
      .updateTable("messages")
      .set({ published: false })
      .where("id", "=", withdrawn)
      .execute();

    turn = await send("Answer the customer");
    const lost = await attempt("before-the-loss");
    await lost.report("run.started", { status: "running" });
    await lost.say("I look for the address.");
    const step = async (callId: string, outcome?: "declined") => {
      const call = { callId, tool: { namespace: "harness", name: "Bash" } };
      await lost.report("tool.started", { ...call, arguments: { command: callId } });
      await lost.report("tool.completed", {
        ...call,
        isError: true,
        output: { text: "no" },
        ...(outcome ? { outcome } : {}),
      });
    };
    await step("send the mail");
    await step("delete the list", "declined");
    let asking = lost;
    /** Asks, and returns how its person answers it. */
    const ask = async (title: string, secret = false) => {
      const tool = { namespace: "opensteer", name: "ask_person" };
      await asking.report("tool.started", { callId: title, tool, arguments: { title } });
      const { request } = await store.requests.create({
        callId: title,
        kind: "person.question",
        mode: "durable",
        originatingRunId: turn.run.id,
        originatingThreadId: thread.id,
        requestedBy: userId,
        requiredActor: "requester",
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title,
          fields: [{ id: "it", prompt: `${title}?`, custom: true, multiSelect: false, secret }],
        },
      });
      return async (answer: string | null) =>
        store.requests.answerPersonQuestion({
          requestId: request.id,
          resolvedBy: userId,
          expectedRevision: (await store.requests.revision(request.id))!,
          response:
            answer === null
              ? { kind: "external", value: { decision: "declined" } }
              : { kind: "form", answers: { it: [answer] } },
        });
    };
    const address = await ask("Which address");
    const password = await ask("Which password", true);
    const key = await ask("Which key", true);
    const street = await ask("Which street");
    const pin = await ask("Which pin", true);
    const door = await ask("Which door");
    await ask("Which colour");
    // The person's answers go to a call whose computer is already gone.
    await address("Harbour Street 4");
    await password("hunter2");
    await database
      .updateTable("requestContinuations")
      .set({ status: "delivered" })
      .where("status", "=", "waiting")
      .execute();
    await lose();
    // The note is written, and the computer still away.
    await key(null);
    await street("Mill Lane");
    // A word no ID can hold: four digits turn up in one now and then.
    await pin("tulip");
    /** The questions whose answer would come as a message of its own now that the Run is over. */
    const comeLater = async () =>
      (await store.requests.listPendingContinuations()).map(
        ({ request }) => request.presentation.title,
      );

    // The engine finds no conversation. The same Run goes on in a new one, and reads the note.
    const resumed = await attempt("after-the-loss");
    expect(resumed.providerSessionReference).toBe("written-nowhere");
    expect(resumed.initialContext).toBeNull();
    expect(resumed.inputs).toMatch(/unknown whether it took effect: Bash .*send the mail/u);
    expect(resumed.inputs).toMatch(/Declined in the present work: Bash .*delete the list/u);
    expect(resumed.inputs).toContain("'Which address' was answered");
    expect(resumed.inputs).toContain("'Which street' was answered: Which street? Mill Lane");
    expect(resumed.inputs).toMatch(
      /'Which pin' was answered\. The answer comes to you as a message/u,
    );
    await door("The left one");
    await resumed.missing();
    expect(await run()).toMatchObject({ status: "queued" });
    expect((await run()).providerSessionId).not.toBe(lost.providerSessionId);
    const anew = await attempt("anew");
    expect(anew.providerSessionReference).toBeNull();
    expect(anew.inputs).toMatch(
      /turn was cut off.*work before this one with: Alex is a customer\..*Answer the customer/u,
    );
    expect(anew.inputs).toContain("'Which address' was answered: Which address? Harbour Street 4");
    expect(anew.inputs).toMatch(/'Which password' was answered with a secret/u);
    expect(anew.inputs).toContain("'Which key' was dismissed without an answer.");
    expect(anew.inputs).toContain("'Which door' was answered: Which door? The left one");
    expect(anew.inputs.match(/'Which address' was/gu)).toHaveLength(1);
    expect(anew.inputs).not.toContain("tulip");
    expect(anew.inputs).not.toMatch(/hunter2|'Which colour' was/u);
    const history = JSON.stringify(anew.initialContext?.messages);
    expect(history).toContain("Who is Alex?");
    expect(history).toContain("Alex is a customer.");

    // It has nothing left to lose, so it is not tried again.
    await anew.missing();
    expect(await run()).toMatchObject({ status: "failed" });
    // No agent ever started with that note: each answer still comes. The first two went to a call.
    expect((await comeLater()).toSorted()).toEqual([
      "Which door",
      "Which key",
      "Which pin",
      "Which street",
    ]);

    // This one starts with its note, so only what the note did not say in full still comes.
    turn = await send("Once more");
    const cut = await attempt("before-the-next-loss");
    await cut.report("run.started", { status: "running" });
    asking = cut;
    const bed = await ask("Which bed");
    const code = await ask("Which code", true);
    const long = await ask("Which story");
    await lose();
    await bed("The soft one");
    await code("0815");
    await long("Once upon a time ".repeat(2_000));
    const back = await attempt("after-the-next-loss");
    expect(back.inputs).toContain("'Which bed' was answered: Which bed? The soft one");
    expect(back.inputs).toMatch(/'Which story' was answered\. The answer comes to you/u);
    await back.report("run.started", { status: "running" });
    await back.report("run.completed", { status: "completed" });
    const later = await comeLater();
    expect(later).toEqual(expect.arrayContaining(["Which code", "Which story"]));
    expect(later).not.toContain("Which bed");

    // A note without room for one more answer is handed out as it is.
    turn = await send("And again");
    const full = await attempt("before-the-last-loss");
    await full.report("run.started", { status: "running" });
    asking = full;
    const cup = await ask("Which cup");
    await lose();
    await cup("The blue one");
    const note = await database
      .selectFrom("messages")
      .select(["id", "content"])
      .where("runId", "=", turn.run.id)
      .where("kind", "=", "continuation")
      .executeTakeFirstOrThrow();
    const room = messageContentMaxSerializedBytes - Buffer.byteLength(JSON.stringify(note.content));
    const padding = { type: "text" as const, text: "x".repeat(Math.floor(room / 2) - 60) };
    await database
      .updateTable("messages")
      .set({ content: jsonValue([...note.content, padding, padding]) })
      .where("id", "=", note.id)
      .execute();
    const last = await attempt("after-the-last-loss");
    expect(last.inputs).toContain("And again");
    expect(last.inputs).not.toContain("'Which cup' was");
    await last.report("run.started", { status: "running" });
    await last.report("run.completed", { status: "completed" });
    expect(await comeLater()).toContain("Which cup");
  });

  it("0131 migration rotates idle pre-overhaul (personal_context=true, person_lineage=false) sessions while preserving own and non-personal sessions", async ({
    storeFixture,
  }) => {
    const { store, database, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const preOverhaul = await createRunFixture("mig-0131-pre-overhaul");
    const ownTask = await createRunFixture("mig-0131-own");
    const nonPersonal = await createRunFixture("mig-0131-non-personal");

    const seedCompletedSession = async (
      fixture: typeof preOverhaul,
      flags: { personalContext: boolean; personLineage: boolean; reference: string },
    ) => {
      const turn = await enqueueHumanTrigger({
        threadId: fixture.thread.id,
        requestedBy: fixture.userId,
        content: [{ type: "text", text: "seed" }],
        idempotencyKey: `mig-0131-${flags.reference}`,
      });
      await store.claimCommand(turn.command.id, "mig-dispatcher");
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: fixture.thread.harnessInstanceId,
        leaseTokenHash: `lease-${flags.reference}`,
        runnerBootId: "mig-boot-1",
        runnerId: fixture.runnerId,
        runId: turn.run.id,
        threadId: fixture.thread.id,
      });
      await store.bindProviderSession({
        bindingGeneration: binding.bindingGeneration,
        harnessInstanceId: fixture.thread.harnessInstanceId,
        providerSessionId: binding.providerSessionId,
        providerSessionReference: flags.reference,
        runId: turn.run.id,
        runnerBootId: "mig-boot-1",
        runnerId: fixture.runnerId,
        threadId: fixture.thread.id,
      });
      const base = {
        bindingGeneration: binding.bindingGeneration,
        environmentId: fixture.environmentId,
        runId: turn.run.id,
        threadId: fixture.thread.id,
      };
      await store.commitRunnerEvent({
        environmentId: fixture.environmentId,
        runnerId: fixture.runnerId,
        runnerBootId: "mig-boot-1",
        event: pendingEvent({
          ...base,
          ordinal: 0,
          type: "run.started",
          data: { status: "running" },
        }),
      });
      await store.commitRunnerEvent({
        environmentId: fixture.environmentId,
        runnerId: fixture.runnerId,
        runnerBootId: "mig-boot-1",
        event: pendingEvent({
          ...base,
          ordinal: 1,
          type: "run.completed",
          data: { status: "completed" },
        }),
      });
      await database
        .updateTable("providerSessions")
        .set({ personalContext: flags.personalContext, personLineage: flags.personLineage })
        .where("id", "=", binding.providerSessionId)
        .execute();
      return binding.providerSessionId;
    };

    const preId = await seedCompletedSession(preOverhaul, {
      personalContext: true,
      personLineage: false,
      reference: "codex-others-rollout-1",
    });
    const ownId = await seedCompletedSession(ownTask, {
      personalContext: true,
      personLineage: true,
      reference: "codex-own-rollout-1",
    });
    const nonPersonalId = await seedCompletedSession(nonPersonal, {
      personalContext: false,
      personLineage: false,
      reference: "codex-anyone-rollout-1",
    });

    const migrations = await migrationProvider().getMigrations();
    const m0131 = migrations["0131_retire_pre_overhaul_stripped_personal_sessions"];
    expect(m0131).toBeDefined();
    await m0131!.up(database);

    const preSessions = await database
      .selectFrom("providerSessions")
      .select([
        "id",
        "active",
        "status",
        "providerSessionReference",
        "personalContext",
        "personLineage",
      ])
      .where("threadId", "=", preOverhaul.thread.id)
      .orderBy("createdAt", "asc")
      .execute();
    expect(preSessions).toHaveLength(2);
    expect(preSessions[0]).toMatchObject({
      active: false,
      id: preId,
      providerSessionReference: "codex-others-rollout-1",
      status: "stopped",
    });
    expect(preSessions[1]).toMatchObject({
      active: true,
      personalContext: true,
      personLineage: false,
      providerSessionReference: null,
      status: "starting",
    });

    const ownSessions = await database
      .selectFrom("providerSessions")
      .select(["id", "active", "providerSessionReference"])
      .where("threadId", "=", ownTask.thread.id)
      .execute();
    expect(ownSessions).toEqual([
      { active: true, id: ownId, providerSessionReference: "codex-own-rollout-1" },
    ]);

    const nonPersonalSessions = await database
      .selectFrom("providerSessions")
      .select(["id", "active", "providerSessionReference"])
      .where("threadId", "=", nonPersonal.thread.id)
      .execute();
    expect(nonPersonalSessions).toEqual([
      { active: true, id: nonPersonalId, providerSessionReference: "codex-anyone-rollout-1" },
    ]);
  });
});
