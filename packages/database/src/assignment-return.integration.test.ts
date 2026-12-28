import { recoverLostRunTransaction } from "./run-recovery.js";
import { setThreadLimitRecovery, admitUsageLimitResume } from "./usage-limit-recovery-store.js";
import { lockCommandIdempotency, threadPathLinks, jsonValue } from "./store-primitives.js";
import { cancelAssignmentInTransaction } from "./assignment-store.js";
import { cancelPending } from "./request-cancellation.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { readTranscriptItem, readTranscriptPage } from "./personal-sync-store.js";
import { lockPersonalSyncState } from "./personal-transaction.js";
import {
  createId,
  createToolOutput,
  harnessUsageLimitFailureCode,
  ModelSelectionSchema,
  type AssignmentId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import type { PendingAgentEventV2 } from "@opensteer/protocol";

import { withTimeout } from "@opensteer/shared/withTimeout";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import {
  beginAssignmentResultWait,
  deliverTaskQuestionNotice,
  endAssignmentResultWait,
  readAssignmentResult,
  recoverAssignmentResultWaits,
} from "./thread-inbox.js";
import type { ThreadCallerAuthority } from "./thread-caller.js";
import {
  describeStore,
  liveRequest,
  pendingEvent,
  sealedTestRequestResponse,
  testContinuationIdentity,
  testModelSelection,
  type StoreFixture,
} from "./store.integration.test-support.js";
function byDeadline<T>(promise: Promise<T>, message: string) {
  return withTimeout(promise, 5_000, {
    timeoutError: () => new Error(message),
  });
}
async function deliveryFixture(storeFixture: StoreFixture, suffix: string, steering = true) {
  const { store, database } = storeFixture;
  const f = await storeFixture.startRunFixture(suffix);
  if (!steering)
    await database
      .updateTable("runners")
      .set({
        moduleDescriptors: sql`jsonb_set(module_descriptors, '{agents,harnessDrivers,0,steering}', 'false')`,
      })
      .where("id", "=", f.runnerId)
      .execute();
  const authority: ThreadCallerAuthority = {
    kind: "run",
    userId: f.userId,

    accessMode: f.thread.accessMode,
    scope: {
      runId: f.run.id,
      threadId: f.thread.id,
      environmentId: f.environmentId,
      requestedBy: f.userId,
      runnerId: f.runnerId,
      runnerBootId: f.runnerBootId,
      bindingGeneration: f.bindingGeneration,
    },
  };
  const delegate = async (
    title: string,
    origin: Parameters<StoreFixture["store"]["delegateThread"]>[0]["origin"] = {
      kind: "run",
      parentRunId: f.run.id,
      parentThreadId: f.thread.id,
    },
    key = title,
  ) => {
    const task = await store.delegateThread({
      accessMode: f.thread.accessMode,
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: `${suffix}-${key}`,
      modelSelection: testModelSelection,
      origin,
      task: [
        {
          type: "text",
          text: title,
        },
      ],
      title,
    });
    await store.claimCommand(task.command.id, `${suffix}-${key}-dispatcher`);
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: f.harnessInstance.id,
      leaseTokenHash: `${suffix}-${key}-lease`,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      runId: task.run.id,
      threadId: task.thread.id,
    });
    const commit = (event: Parameters<typeof pendingEvent>[0]) =>
      store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent(event),
      });
    const event = {
      environmentId: f.environmentId,
      bindingGeneration: binding.bindingGeneration,
      runId: task.run.id,
      threadId: task.thread.id,
    };
    await commit({
      ...event,
      ordinal: 0,
      type: "run.started",
      data: {
        status: "running",
      },
    });
    const emit = <T extends PendingAgentEventV2>(detail: Pick<T, "ordinal" | "type" | "data">) =>
      commit({ ...event, ...detail });
    const reply = (ordinal: number, text: string) =>
      emit({
        ordinal,
        type: "assistant.message",
        data: { content: [{ type: "text", text }], messageId: createId("message") },
      });
    return {
      ...task,
      emit,
      reply,
      settle: async (text: string) => {
        await reply(1, text);
        await emit({ ordinal: 2, type: "run.completed", data: { status: "completed" } });
      },
    };
  };
  const returns = () =>
    database
      .selectFrom("threadInputs")
      .innerJoin("messages", "messages.id", "threadInputs.messageId")
      .select(["messages.id", "messages.content", "threadInputs.state", "threadInputs.policy"])
      .where("threadInputs.threadId", "=", f.thread.id)
      .where("messages.kind", "=", "continuation")
      .where("threadInputs.state", "!=", "cancelled")
      .orderBy("messages.sequence", "asc")
      .execute();
  const read = (assignmentId: AssignmentId) =>
    readAssignmentResult(database, {
      assignmentId,
      authority,
    });
  const begin = (assignmentId: AssignmentId) =>
    beginAssignmentResultWait(database, {
      assignmentId,
      authority,
      timeoutMs: 100_000,
    });
  const race = async (first: () => Promise<unknown>, second: () => Promise<unknown>) => {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = database.transaction().execute(async (tx) => {
      await lockPersonalSyncState(tx);
      held.resolve();
      await byDeadline(
        release.promise,
        "Concurrent return transactions never released their fence",
      );
    });
    let operations: Promise<unknown>[] = [];
    try {
      await byDeadline(held.promise, "Return race never acquired the Deployment fence");
      operations = [first(), second()];
      for (const operation of operations) void operation.catch(() => {});
      await vi.waitFor(
        async () => {
          const { rows } = await sql<{
            waiting: number;
          }>`select count(*)::integer as waiting
          from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(
            database,
          );
          expect(
            rows[0]!.waiting,
            "Both return transactions never reached the fence",
          ).toBeGreaterThanOrEqual(2);
        },
        {
          timeout: 2_000,
        },
      );
    } finally {
      release.resolve();
      await byDeadline(blocker, "Return race fence never committed");
    }
    return byDeadline(Promise.all(operations), "Concurrent return transactions never settled");
  };
  return {
    ...storeFixture,
    f,
    authority,
    delegate,
    returns,
    read,
    begin,
    race,
  };
}
async function wokenWorker(
  s: Awaited<ReturnType<typeof deliveryFixture>>,
  root?: {
    readonly run: { readonly id: RunId };
    readonly thread: { readonly id: ThreadId };
  },
) {
  const task = await s.delegate(
    "Background worker",
    root && {
      kind: "run",
      parentRunId: root.run.id,
      parentThreadId: root.thread.id,
    },
  );
  const origin = { kind: "run", parentRunId: task.run.id, parentThreadId: task.thread.id } as const;
  const nodeId = createId("executionNode");
  await task.emit({
    ordinal: 1,
    type: "node.started",
    data: {
      nodeId,
      kind: "task",
      title: "Background command",
      model: null,
      nativeRef: "first-command",
      originCallId: null,
      parentNodeId: null,
      prompt: null,
      sessionRef: null,
    },
  });
  await task.reply(2, "The initial answer.");
  await task.emit({
    ordinal: 3,
    type: "run.phase",
    data: { phase: "background", holdsCompletion: false },
  });
  await expect(s.store.drainAssignmentReturn(task.assignment.id)).resolves.toBe("settled");
  const assignment = () =>
    s.database
      .selectFrom("delegations")
      .selectAll()
      .where("id", "=", task.assignment.id)
      .executeTakeFirstOrThrow();
  expect(await assignment()).toMatchObject({
    status: "completed",
    resultRunId: task.run.id,
    resultStatus: "delivered",
  });
  await task.emit({
    ordinal: 4,
    type: "node.completed",
    data: { nodeId, status: "completed", result: "Command ended", usage: null },
  });
  await task.emit({ ordinal: 5, type: "run.phase", data: { phase: "turn" } });
  let ordinal = 6;
  const emitNext = (event: Omit<Parameters<typeof task.emit>[0], "ordinal">) =>
    task.emit({ ...event, ordinal: ordinal++ });
  const choose = (idempotencyKey: string, modelSelection: unknown) =>
    s.store.updateThreadExecutionSelection({
      threadId: task.thread.id,
      requestedBy: s.f.userId,
      harnessInstanceId: task.run.harnessInstanceId,
      continuationIdentity: testContinuationIdentity,
      idempotencyKey,
      modelSelection: ModelSelectionSchema.parse(modelSelection),
    });
  return {
    ...task,
    assignmentRow: assignment,
    changeNextModel: () => choose("next-model", { ...testModelSelection, modelId: "next" }),
    pickBack: () => choose("picked-back", testModelSelection),
    origin,
    emitNext,
    background: () =>
      emitNext({
        type: "run.phase",
        data: { phase: "background", holdsCompletion: false },
      }),
    ask: () =>
      s.store.requests.create({
        callId: "choose-format",
        kind: "person.question",
        mode: "durable",
        originatingRunId: task.run.id,
        originatingThreadId: task.thread.id,
        requestedBy: s.f.userId,
        requiredActor: "requester",
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title: "Choose a format",
          fields: [
            {
              id: "format",
              prompt: "Which format?",
              custom: true,
              multiSelect: false,
              secret: false,
            },
          ],
        },
      }),
    receive: async (messageId: MessageId, text: string) => {
      const input = await s.database
        .selectFrom("threadInputs")
        .selectAll()
        .where("messageId", "=", messageId)
        .executeTakeFirstOrThrow();
      expect(input).toMatchObject({
        assignmentId: task.assignment.id,
        runId: task.run.id,
        state: "claimed",
        steerCommandId: expect.any(String),
      });
      const commandId = input.steerCommandId!;
      const claim = await s.store.claimCommand(commandId, "background-input-dispatch");
      expect(claim?.command.status).toBe("dispatched");
      expect(claim?.terminalFailure).toBeUndefined();
      const dispatched = await s.store.loadSteerDispatchInput(commandId);
      expect(dispatched.runId).toBe(task.run.id);
      expect(JSON.stringify(dispatched.message.content)).toContain(text);
      await emitNext({ type: "message.injected", data: { messageId } });
      await emitNext({ type: "run.phase", data: { phase: "turn" } });
      await expect(
        s.database
          .selectFrom("threadInputs")
          .select("state")
          .where("messageId", "=", messageId)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ state: "delivered" });
    },
  };
}

describeStore("Assignment result delivery", (it) => {
  for (const awaited of [false, true]) {
    it(`delivers a background assignment while its command lives (awaited: ${awaited})`, async ({
      storeFixture,
    }) => {
      const s = await deliveryFixture(storeFixture, "return-background");
      const task = await s.delegate("Background command");
      const nodeId = createId("executionNode");
      let ordinal = 1;
      await task.emit({
        ordinal: ordinal++,
        type: "node.started",
        data: {
          nodeId,
          kind: "task",
          ...(awaited ? { awaited } : {}),
          model: null,
          nativeRef: "command-1",
          originCallId: null,
          parentNodeId: null,
          prompt: null,
          sessionRef: null,
          title: "Background command",
        },
      });
      await task.reply(ordinal++, "The turn's answer.");
      await task.emit({
        ordinal: ordinal++,
        type: "run.phase",
        data: { phase: "background", holdsCompletion: awaited },
      });
      // Runner activity checkpoints preserve the current classification.
      await task.emit({ ordinal: ordinal++, type: "run.phase", data: { phase: "background" } });
      const readRun = () =>
        s.database
          .selectFrom("runs")
          .select([
            "backgroundDeadlineAt",
            "backgroundHoldsCompletion",
            "phase",
            "status",
            "revision",
          ])
          .where("id", "=", task.run.id)
          .executeTakeFirstOrThrow();
      const readNode = async () => {
        const page = await readTranscriptPage(s.database, {
          viewerId: s.f.userId,
          scope: { kind: "thread", threadId: task.thread.id },
        });
        if (page.kind !== "page") throw new Error("Expected worker history");
        const card = page.items.find(
          (item) => item.kind === "node" && item.executionNodeId === nodeId,
        );
        return card?.kind === "node" ? card.node : null;
      };
      const background = await readRun();
      expect(background).toMatchObject({
        backgroundDeadlineAt: expect.any(Date),
        backgroundHoldsCompletion: awaited,
        phase: "background",
        status: "running",
      });
      expect(await readNode()).toMatchObject({ awaited, status: "running" });
      if (awaited) {
        expect((await s.read(task.assignment.id)).assignment.status).toBe("open");
        expect(await s.returns()).toEqual([]);
        await task.emit({
          ordinal: ordinal++,
          type: "node.updated",
          data: { nodeId, awaited: false },
        });
        await task.emit({
          ordinal: ordinal++,
          type: "run.phase",
          data: { phase: "background", holdsCompletion: false },
        });
        expect((await readRun()).revision).not.toBe(background.revision);
      }

      await expect(s.store.drainAssignmentReturn(task.assignment.id)).resolves.toBe("settled");
      const [returned] = await s.returns();
      expect(returned?.content).toMatchObject([
        { text: expect.stringContaining("The turn's answer.") },
      ]);
      expect(await readRun()).toMatchObject({
        backgroundHoldsCompletion: false,
        phase: "background",
        status: "running",
      });
      expect(await readNode()).toMatchObject({ awaited: false, status: "running" });
      const assignmentResult = () =>
        s.database
          .selectFrom("delegations")
          .select(["finishedAt", "resultRunId", "resultStatus", "resultText", "status"])
          .where("id", "=", task.assignment.id)
          .executeTakeFirstOrThrow();
      const settled = await assignmentResult();
      expect(settled).toMatchObject({
        resultRunId: task.run.id,
        resultText: "The turn's answer.",
        resultStatus: "delivered",
        status: "completed",
      });

      await task.emit({ ordinal: ordinal++, type: "run.phase", data: { phase: "turn" } });
      await task.emit({
        ordinal: ordinal++,
        type: "node.completed",
        data: { nodeId, status: "completed", result: "The command ended.", usage: null },
      });
      await task.reply(ordinal++, "The command's later answer.");
      await task.emit({ ordinal, type: "run.completed", data: { status: "completed" } });
      await expect(s.store.drainAssignmentReturn(task.assignment.id)).resolves.toBe("settled");
      expect(await assignmentResult()).toEqual(settled);
      expect(await s.returns()).toEqual([returned]);
      expect((await readRun()).status).toBe("completed");
    });
  }
  for (const cancelled of [false, true]) {
    it(`checks new work from a live Run after its assignment settles (cancelled: ${cancelled})`, async ({
      storeFixture,
    }) => {
      const s = await deliveryFixture(storeFixture, "return-background-new-work");
      const task = await s.delegate("Background worker");
      let ordinal = 1;
      if (cancelled) {
        // Exercise the gates before cancellation cleanup revokes the Run's grant.
        await commitPersonalMutation(s.database, (tx) =>
          cancelAssignmentInTransaction(tx, {
            actorRunId: s.f.run.id,
            assignmentId: task.assignment.id,
            idempotencyKey: "cancel-background-worker",
            requestedBy: s.f.userId,
          }),
        );
      } else {
        await task.reply(ordinal++, "The initial answer.");
        await task.emit({
          ordinal: ordinal++,
          type: "run.phase",
          data: { phase: "background", holdsCompletion: false },
        });
        await expect(s.store.drainAssignmentReturn(task.assignment.id)).resolves.toBe("settled");
        await expect(
          s.database
            .selectFrom("delegations")
            .select(["status", "resultRunId", "resultStatus"])
            .where("id", "=", task.assignment.id)
            .executeTakeFirstOrThrow(),
        ).resolves.toEqual({
          status: "completed",
          resultRunId: task.run.id,
          resultStatus: "delivered",
        });
        await task.emit({ ordinal: ordinal++, type: "run.phase", data: { phase: "turn" } });
      }

      const requestId = createId("request");
      await task.emit({
        ordinal,
        type: "request.opened",
        data: {
          request: liveRequest({
            harnessInstanceId: task.run.harnessInstanceId,
            id: requestId,
            presentation: {
              kind: "choice",
              options: [{ hint: "confirm", id: "yes", label: "Yes" }],
              title: "Confirm the next step",
            },
            requestedBy: s.f.userId,
            runId: task.run.id,
            threadId: task.thread.id,
          }),
        },
      });
      expect(await s.store.requests.get(requestId)).toMatchObject({
        status: cancelled ? "cancelled" : "pending",
        cancellationReason: cancelled ? "source-closed" : null,
      });

      await deliverTaskQuestionNotice(s.database, requestId, () => false);
      const notice = await s.database
        .selectFrom("taskQuestionNotices")
        .select("messageId")
        .where("requestId", "=", requestId)
        .executeTakeFirst();
      if (cancelled) {
        expect(notice).toBeUndefined();
      } else {
        expect(notice).toEqual({ messageId: expect.any(String) });
        const { command } = await s.store.enqueueRunnerControl({
          type: "request.respond",
          idempotencyKey: "answer-background-worker",
          requestId,
          expectedRevision: (await s.store.requests.revision(requestId))!,
          requestedBy: s.f.userId,
          response: { kind: "choice", optionId: "yes" },
          sealedResponse: sealedTestRequestResponse(),
          runId: task.run.id,
          threadId: task.thread.id,
        });
        await s.store.claimCommand(command.id, "background-answer-dispatcher");
        await s.store.succeedCommand(command.id);
        expect(await s.store.requests.get(requestId)).toMatchObject({ status: "fulfilled" });
      }

      const hostRequest = s.store.requests.create({
        callId: "ask-about-command",
        kind: "person.question",
        mode: "durable",
        originatingRunId: task.run.id,
        originatingThreadId: task.thread.id,
        requestedBy: s.f.userId,
        requiredActor: "requester",
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title: "Choose a format",
          fields: [
            {
              id: "format",
              prompt: "Which format?",
              custom: true,
              multiSelect: false,
              secret: false,
            },
          ],
        },
      });
      const nestedOrigin = {
        kind: "run",
        parentRunId: task.run.id,
        parentThreadId: task.thread.id,
      } as const;
      if (cancelled) {
        await expect(hostRequest).rejects.toMatchObject({
          code: "conflict",
          message: "This task is no longer open, so it cannot ask for anything new",
        });
        await expect(s.delegate("Follow-up task", nestedOrigin)).rejects.toMatchObject({
          code: "conflict",
          message: "Parent delegation is finished",
        });
      } else {
        await expect(hostRequest).resolves.toMatchObject({ request: { status: "pending" } });
        await expect(s.delegate("Follow-up task", nestedOrigin)).resolves.toMatchObject({
          assignment: { parentThreadId: task.thread.id, status: "open" },
        });
      }
    });
  }
  it("returns a delegated task whose agent read the person's answer in its note after a loss", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-after-a-loss");
    const { store, database } = storeFixture;
    const worker = await s.delegate("Convert the file");
    await worker.emit({
      ordinal: 1,
      type: "tool.started",
      data: {
        callId: "format",
        tool: { namespace: "opensteer", name: "ask_person" },
        arguments: { title: "Which format" },
      },
    });
    const { request } = await store.requests.create({
      callId: "format",
      kind: "person.question",
      mode: "durable",
      originatingRunId: worker.run.id,
      originatingThreadId: worker.thread.id,
      requestedBy: s.f.userId,
      requiredActor: "requester",
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Which format",
        fields: [
          { id: "it", prompt: "Which format?", custom: true, multiSelect: false, secret: false },
        ],
      },
    });
    await commitPersonalMutation(database, (tx) =>
      recoverLostRunTransaction(tx, {
        failure: {
          code: "runner_restarted",
          message: "Runner restarted",
          retryable: false,
          status: "failed",
        },
        links: threadPathLinks,
        mayStillRun: false,
        now: new Date(),
        runId: worker.run.id,
      }),
    );
    await store.requests.answerPersonQuestion({
      requestId: request.id,
      resolvedBy: s.f.userId,
      response: { kind: "form", answers: { it: ["CSV"] } },
      expectedRevision: (await store.requests.revision(request.id))!,
    });
    const { id: commandId } = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", worker.run.id)
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(commandId, "after-the-loss");
    const { firstOrdinal, inputs } = await store.loadRunDispatchContext(commandId);
    expect(JSON.stringify(inputs)).toContain("Which format? CSV");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: s.f.harnessInstance.id,
      leaseTokenHash: "after-the-loss",
      runnerBootId: s.f.runnerBootId,
      runnerId: s.f.runnerId,
      runId: worker.run.id,
      threadId: worker.thread.id,
    });
    const steps = [
      { type: "run.started", data: { status: "running" } },
      {
        type: "assistant.message",
        data: { content: [{ type: "text", text: "Done as CSV." }], messageId: createId("message") },
      },
      { type: "run.completed", data: { status: "completed" } },
    ] as const;
    for (const [index, step] of steps.entries())
      await store.commitRunnerEvent({
        environmentId: s.f.environmentId,
        runnerBootId: s.f.runnerBootId,
        runnerId: s.f.runnerId,
        event: pendingEvent({
          environmentId: s.f.environmentId,
          bindingGeneration: binding.bindingGeneration,
          runId: worker.run.id,
          threadId: worker.thread.id,
          ordinal: firstOrdinal + index,
          ...step,
        }),
      });

    expect(await store.requests.listPendingContinuations()).toEqual([]);
    const returned = await database
      .selectFrom("delegations")
      .select(["status", "resultText"])
      .where("id", "=", worker.assignment.id)
      .executeTakeFirstOrThrow();
    expect(returned).toEqual({ status: "completed", resultText: "Done as CSV." });
  });
  it("delivers an answered durable Request and the person's message to the early-settled Run", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-background-inputs");
    const worker = await wokenWorker(s);
    const { request } = await worker.ask();
    const answer = { kind: "form" as const, answers: { format: ["CSV"] } };
    await s.store.requests.answerPersonQuestion({
      requestId: request.id,
      resolvedBy: s.f.userId,
      response: answer,
      expectedRevision: (await s.store.requests.revision(request.id))!,
    });
    await worker.background();
    await worker.changeNextModel();
    const [pending] = await s.store.requests.listPendingContinuations();
    expect(pending?.request).toMatchObject({
      id: request.id,
      status: "fulfilled",
      response: answer,
    });
    const response = pending?.request.response;
    if (response?.kind !== "form") throw new Error("The continuation has no form answer");
    const continuation = await s.store.enqueueThreadInput({
      requestedBy: s.f.userId,
      threadId: worker.thread.id,
      idempotencyKey: `request-continuation:${request.id}`,
      policy: "queue",
      source: {
        kind: "platform",
        cause: "request-resolved",
        referenceId: request.id,
        sourceRunId: worker.run.id,
      },
      content: [
        {
          type: "text",
          text: `Format: ${response.answers.format?.[0]}`,
        },
      ],
    });
    expect(continuation.disposition).toBe("steering");
    await s.store.requests.recordContinuationAttempt({
      requestId: request.id,
      reason: null,
      status: "queued",
    });
    await worker.receive(continuation.message.id, "Format: CSV");

    await worker.background();
    const liveRequestId = createId("request");
    await worker.emitNext({
      type: "request.opened",
      data: {
        request: liveRequest({
          harnessInstanceId: worker.run.harnessInstanceId,
          id: liveRequestId,
          presentation: {
            kind: "choice",
            options: [{ hint: "confirm", id: "yes", label: "Yes" }],
            title: "Confirm sorting",
          },
          requestedBy: s.f.userId,
          runId: worker.run.id,
          threadId: worker.thread.id,
        }),
      },
    });
    // Picking the Run's own model again lets the person's next turn join it.
    await worker.pickBack();
    const message = await s.store.enqueueThreadInput({
      requestedBy: s.f.userId,
      threadId: worker.thread.id,
      idempotencyKey: "background-human-follow-up",
      policy: "queue",
      source: { kind: "human" },
      content: [{ type: "text", text: "Sort it by date" }],
    });
    expect(message.disposition).toBe("pending");
    await worker.emitNext({
      type: "request.cancelled",
      data: { requestId: liveRequestId, reason: "source-closed" },
    });
    await worker.receive(message.message.id, "Sort it by date");
  });

  it("keeps an agent's follow-up queued during the early-settled Run's turn for the next Run", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-background-agent-follow-up");
    const worker = await wokenWorker(s);
    const queued = await s.store.enqueueThreadInput({
      requestedBy: s.f.userId,
      threadId: worker.thread.id,
      idempotencyKey: "background-agent-follow-up",
      policy: "queue",
      source: { kind: "agent", runId: s.f.run.id },
      content: [{ type: "text", text: "Also check the archive" }],
    });
    expect(queued.disposition).toBe("pending");
    await worker.emitNext({ type: "run.completed", data: { status: "completed" } });
    const input = await s.database
      .selectFrom("threadInputs")
      .select(["assignmentId", "cancelReason", "state"])
      .where("messageId", "=", queued.message.id)
      .executeTakeFirstOrThrow();
    expect(input).toMatchObject({ assignmentId: null, cancelReason: null });
    expect(input.state).not.toBe("cancelled");
  });

  it("keeps a child's assignment open through session recovery after a Runner restart", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "restart-child");
    const child = await s.delegate("Survive restart");
    await s.database
      .updateTable("providerSessions")
      .set({ providerSessionReference: "child-session" })
      .where("threadId", "=", child.thread.id)
      .execute();
    const outcome = await commitPersonalMutation(s.database, (tx) =>
      recoverLostRunTransaction(tx, {
        runId: child.run.id,
        links: threadPathLinks,
        mayStillRun: false,
        now: new Date(),
        failure: {
          status: "failed",
          code: "runner_lost",
          message: "The computer restarted.",
          retryable: false,
        },
      }),
    );
    expect(outcome.status).toBe("recovered");
    expect(
      await s.database
        .selectFrom("delegations")
        .select("status")
        .where("id", "=", child.assignment.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "open" });
    expect(await s.returns()).toEqual([]);
  });

  it("keeps the same assignment when the child changes model mid-reply", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "switch-child");
    const child = await s.delegate("Change model");
    const modelSelection = ModelSelectionSchema.parse({
      ...testModelSelection,
      modelId: "other-model",
    });
    const sent = await s.store.enqueueThreadInput({
      requestedBy: s.f.userId,
      threadId: child.thread.id,
      source: { kind: "human" },
      policy: "auto",
      idempotencyKey: "switch-child",
      content: [{ type: "text", text: "Continue on this model" }],
      execution: { harnessInstanceId: child.run.harnessInstanceId, modelSelection },
    });
    await child.emit({ ordinal: 1, type: "run.interrupted", data: { status: "interrupted" } });
    await s.store.drainAssignmentReturn(child.assignment.id);
    expect(await s.returns()).toEqual([]);
    const command = await s.database
      .selectFrom("runs")
      .innerJoin("commands", "commands.runId", "runs.id")
      .select("commands.id")
      .where("runs.seedInputId", "=", sent.message.id)
      .where("commands.type", "=", "run.execute")
      .executeTakeFirstOrThrow();
    await s.store.claimCommand(command.id, "switch-child-next");
    const next = await s.store.loadRunDispatchContext(command.id);
    expect(next.run.modelSelection).toEqual(modelSelection);
    expect(
      await s.database
        .selectFrom("runs")
        .select("assignmentId")
        .where("id", "=", next.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ assignmentId: child.assignment.id });
  });

  it.for(["nested", "cancel", "resume", "other model"] as const)(
    "reports a child's usage limit only after recovery is settled (%s)",
    async (action, { storeFixture }) => {
      const s = await deliveryFixture(storeFixture, "limit-" + action);
      await s.store.notificationState.setUsageLimitRecoveryPolicy({
        userId: s.f.userId,
        policy: { autoResume: true },
      });
      const child = await s.delegate("Reach limit");
      const target = { threadId: child.thread.id, runId: child.run.id, requestedBy: s.f.userId };
      const resetAt = new Date(Date.now() + 3600000).toISOString();
      if (action === "cancel")
        await s.database
          .updateTable("threads")
          .set({ parentThreadId: null })
          .where("id", "=", child.thread.id)
          .execute();
      if (action === "resume" || action === "other model")
        await s.database
          .updateTable("threads")
          .set({
            limitRecovery: jsonValue({
              runId: child.run.id,
              requestId: "own",
              autoResume: true,
              resetAt,
            }),
          })
          .where("id", "=", child.thread.id)
          .execute();
      await child.emit({
        ordinal: 1,
        type: "run.failed",
        data: {
          status: "failed",
          code: harnessUsageLimitFailureCode,
          usageLimitResetAt: resetAt,
          message: "Hit the limit.",
          retryable: false,
        },
      });
      const status = () =>
        s.database
          .selectFrom("delegations")
          .select(["status", "resultStatus"])
          .where("id", "=", child.assignment.id)
          .executeTakeFirstOrThrow();
      if (action !== "nested") {
        expect(await status()).toEqual({ status: "open", resultStatus: "pending" });
        await s.store.drainAssignmentReturn(child.assignment.id);
        expect(await s.returns()).toEqual([]);
        if (action === "cancel") {
          await setThreadLimitRecovery(s.database, {
            ...target,
            resetAt,
            idempotencyKey: "cancel-schedule",
            autoResume: false,
          });
        } else if (action === "other model") {
          // The schedule was for the limit it moves away from, and picking a model starts nothing.
          await s.store.updateThreadExecutionSelection({
            ...target,
            harnessInstanceId: child.run.harnessInstanceId,
            continuationIdentity: testContinuationIdentity,
            idempotencyKey: "other-model",
            modelSelection: ModelSelectionSchema.parse({
              ...testModelSelection,
              modelId: "other-model",
            }),
          });
        } else {
          const past = new Date(Date.now() - 1000).toISOString();
          await sql`update threads set usage_limit_reset_at = ${past}, limit_recovery=jsonb_set(limit_recovery,'{resetAt}',to_jsonb(${past}::text)) where id=${child.thread.id}`.execute(
            s.database,
          );
          expect(await admitUsageLimitResume(s.database, { ...target, resetAt: past })).toBe(true);
          const next = await s.database
            .selectFrom("runs")
            .innerJoin("commands", "commands.runId", "runs.id")
            .select(["commands.id", "runs.assignmentId"])
            .where("runs.threadId", "=", child.thread.id)
            .where("commands.type", "=", "run.execute")
            .where("runs.status", "=", "queued")
            .executeTakeFirstOrThrow();
          expect(next.assignmentId).toBe(child.assignment.id);
          await s.store.claimCommand(next.id, "resumed-child");
          await s.store.failCommand(next.id, "Permanent failure");
        }
      }
      await s.store.drainAssignmentReturn(child.assignment.id);
      await s.store.drainAssignmentReturn(child.assignment.id);
      expect(await status()).toEqual({ status: "failed", resultStatus: "delivered" });
      expect(await s.returns()).toHaveLength(1);
    },
  );

  it("starts in the parent's folder and hands a stopped child's result into a busy reply", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-stopped");
    await s.database
      .updateTable("threads")
      .set({ folder: "project" })
      .where("id", "=", s.f.thread.id)
      .execute();
    const child = await s.delegate("Check project");
    expect(child.thread.folder).toBe("project");
    await child.emit({ ordinal: 1, type: "run.interrupted", data: { status: "interrupted" } });
    await s.store.drainAssignmentReturn(child.assignment.id);
    const [returned] = await s.returns();
    expect(returned?.state).toBe("claimed");
    expect(JSON.stringify(returned?.content)).toContain("Task cancelled");
    expect(
      await s.database
        .selectFrom("threadInputs")
        .select(["runId", "steerCommandId"])
        .where("messageId", "=", returned!.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ runId: s.f.run.id, steerCommandId: expect.any(String) });
  });

  for (const cleared of ["child", "message", "request"] as const)
    it(`ends an idle delegation once the ${cleared} it still waited on goes away`, async ({
      storeFixture,
    }) => {
      const s = await deliveryFixture(storeFixture, `return-idle-${cleared}`);
      const { f, store, database } = s;
      const worker = await s.delegate("Plan the release");
      const workerId = worker.thread.id;
      const row = () =>
        database
          .selectFrom("delegations")
          .select(["status", "resultText", "resultRunId"])
          .where("id", "=", worker.assignment.id)
          .executeTakeFirstOrThrow();
      const open = { status: "open", resultText: null, resultRunId: null };

      if (cleared === "message") {
        const queued = await store.enqueueThreadInput({
          requestedBy: f.userId,
          threadId: workerId,
          idempotencyKey: "idle-follow-up",
          policy: "queue",
          source: { kind: "human" },
          content: [{ type: "text", text: "Then tell the team" }],
        });
        const stop = {
          type: "thread.stop",
          idempotencyKey: "idle-stop",
          threadId: workerId,
          requestedBy: f.userId,
          subject: { kind: "person" },
          authoritySource: { kind: "user-session", userId: f.userId },
        } as const;
        const scope = await store.taskStopScope(stop);
        await store.stopTask(stop, new Set(scope.threadIds));
        await worker.emit({ ordinal: 1, type: "run.interrupted", data: { status: "interrupted" } });
        expect(await row()).toEqual(open);
        await store.cancelThreadInput({
          idempotencyKey: "idle-withdraw",
          messageId: queued.message.id,
          requestedBy: f.userId,
          threadId: workerId,
        });
        expect(await row()).toEqual({
          status: "cancelled",
          resultText: "The task was stopped.",
          resultRunId: worker.run.id,
        });
      } else {
        const child =
          cleared === "child"
            ? await s.delegate("Check the notes", {
                kind: "run",
                parentRunId: worker.run.id,
                parentThreadId: workerId,
              })
            : null;
        const asked = child
          ? null
          : await store.requests.create({
              callId: "idle-question",
              kind: "person.question",
              mode: "durable",
              originatingRunId: worker.run.id,
              originatingThreadId: workerId,
              requestedBy: f.userId,
              requiredActor: "requester",
              payload: { kind: "person.question" },
              presentation: {
                kind: "form",
                title: "Continue?",
                fields: [
                  {
                    id: "answer",
                    prompt: "Ready?",
                    secret: false,
                    custom: true,
                    multiSelect: false,
                  },
                ],
              },
            });
        await worker.settle("The plan is ready.");
        expect(await row()).toEqual(open);
        if (child) {
          await store.cancelAssignment({
            assignmentId: child.assignment.id,
            idempotencyKey: "idle-cancel",
            requestedBy: f.userId,
          });
          // Called off is not stopped: its Run is still at work.
          expect(await row()).toEqual(open);
          await child.emit({
            ordinal: 1,
            type: "run.interrupted",
            data: { status: "interrupted" },
          });
        } else
          await commitPersonalMutation(database, (tx) =>
            cancelPending(tx, {
              reason: "run-ended",
              requestIds: [asked!.request.id],
              resolvedAt: new Date(),
            }),
          );
        expect(await row()).toEqual({
          status: "completed",
          resultText: "The plan is ready.",
          resultRunId: worker.run.id,
        });
      }

      await store.drainAssignmentReturn(worker.assignment.id);
      expect(await s.returns()).toHaveLength(1);
    });

  it("tells a remark on the way from an answer only where the engine does", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-commentary");
    const result = async (
      title: string,
      parts: readonly { text: string; phase?: "commentary" | "final_answer" }[],
    ) => {
      const child = await s.delegate(title);
      let ordinal = 1;
      for (const { text, phase } of parts)
        await child.emit({
          ordinal: ordinal++,
          type: "assistant.message",
          data: {
            content: [{ type: "text", text }],
            messageId: createId("message"),
            ...(phase ? { phase } : {}),
          },
        });
      // It cleans up after itself, as an agent does after an answer too.
      const callId = `status-${title}`;
      await child.emit({
        ordinal: ordinal++,
        type: "tool.started",
        data: { callId, tool: { namespace: "codex", name: "exec_command" }, arguments: {} },
      });
      await child.emit({
        ordinal: ordinal++,
        type: "tool.completed",
        data: { callId, isError: false, output: createToolOutput("ok") },
      });
      await child.emit({ ordinal, type: "run.completed", data: { status: "completed" } });
      return (await s.read(child.assignment.id)).result;
    };
    expect(await result("Remark", [{ text: "I'll read the pages.", phase: "commentary" }])).toBe(
      "The task ended without a final reply. The last it wrote, while it worked:\n\nI'll read the pages.",
    );
    expect(await result("Answer", [{ text: "Two links are broken." }])).toBe(
      "Two links are broken.",
    );
    expect(
      await result("Answer, then a remark", [
        { text: "Two links are broken.", phase: "final_answer" },
        { text: "Closing the shell.", phase: "commentary" },
      ]),
    ).toBe("Two links are broken.\n\nClosing the shell.");
  });

  for (const last of ["answer", "result", "proof", "computer"] as const)
    it(`ends an idle delegation when its last ${last} will never come, or comes late`, async ({
      storeFixture,
    }) => {
      const s = await deliveryFixture(storeFixture, `return-never-${last}`);
      const { f, store, database } = s;
      const worker = await s.delegate("Plan the release");
      const status = async () =>
        (
          await database
            .selectFrom("delegations")
            .select("status")
            .where("id", "=", worker.assignment.id)
            .executeTakeFirstOrThrow()
        ).status;
      /** A temporary computer, as the hosting one cannot be removed. */
      const removeComputer = async () => {
        await database
          .updateTable("runners")
          .set({ kind: "local", ownerKind: "user", ownerUserId: f.userId })
          .where("id", "=", f.runnerId)
          .execute();
        await store.revokeRunner(f.runnerId, f.userId);
      };
      if (last === "answer") {
        const { request } = await store.requests.create({
          callId: "never-question",
          kind: "person.question",
          mode: "durable",
          originatingRunId: worker.run.id,
          originatingThreadId: worker.thread.id,
          requestedBy: f.userId,
          requiredActor: "requester",
          payload: { kind: "person.question" },
          presentation: {
            kind: "form",
            title: "Continue?",
            fields: [
              { id: "answer", prompt: "Ready?", secret: false, custom: true, multiSelect: false },
            ],
          },
        });
        await worker.settle("The plan is ready.");
        await store.requests.answerPersonQuestion({
          requestId: request.id,
          expectedRevision: (await store.requests.revision(request.id))!,
          resolvedBy: f.userId,
          response: { kind: "form", answers: { answer: ["Yes"] } },
        });
        // The answer is on its way.
        expect(await status()).toBe("open");
        await store.requests.recordContinuationAttempt({
          requestId: request.id,
          status: "undeliverable",
          reason: "The task's queue refused it",
        });
        expect(await status()).toBe("completed");
      } else if (last === "result") {
        const child = await s.delegate("Check the notes", {
          kind: "run",
          parentRunId: worker.run.id,
          parentThreadId: worker.thread.id,
        });
        await worker.settle("The plan is ready.");
        await child.settle("The notes are fine.");
        expect(await status()).toBe("open");
        // The computer both work on is gone: nothing can go on there with the result.
        await removeComputer();
        await store.drainAssignmentReturn(child.assignment.id);
        expect(await status()).toBe("completed");
      } else {
        await worker.emit({
          ordinal: 1,
          type: "run.failed",
          data: {
            code: "execution_termination_unproven",
            message: "Stopping could not be confirmed.",
            retryable: false,
            status: "failed",
          },
        });
        expect(await status()).toBe("open");
        if (last === "proof") {
          await worker.emit({
            ordinal: 2,
            type: "run.interrupted",
            data: { status: "interrupted" },
          });
          expect(await status()).toBe("cancelled");
        } else {
          // Its computer was removed: nobody can prove it any more.
          await removeComputer();
          expect(await status()).toBe("failed");
        }
      }
    });

  for (const end of ["sign-in", "stop", "account"] as const)
    it(`keeps a delegation open while its Run waits for a sign-in, and ends it once (${end})`, async ({
      storeFixture,
    }) => {
      const s = await deliveryFixture(storeFixture, `return-signs-in-${end}`);
      const { f, store, database } = s;
      const account = f.harnessInstance.id;
      const { assignment, run, thread } = await store.delegateThread({
        accessMode: f.thread.accessMode,
        createdBy: f.userId,
        environmentId: f.environmentId,
        harnessInstanceId: account,
        idempotencyKey: `signs-in-${end}`,
        modelSelection: testModelSelection,
        origin: { kind: "run", parentRunId: f.run.id, parentThreadId: f.thread.id },
        task: [{ type: "text", text: "Check the mail" }],
        title: "Check the mail",
      });
      const { catalog: ready } = await database
        .selectFrom("harnessCatalogs")
        .select("catalog")
        .where("harnessInstanceId", "=", account)
        .executeTakeFirstOrThrow();
      const reads = (catalog: unknown) =>
        database
          .updateTable("harnessCatalogs")
          .set({ catalog: jsonValue(catalog) } as never)
          .where("harnessInstanceId", "=", account)
          .execute();
      const status = async () =>
        (
          await database
            .selectFrom("delegations")
            .select("status")
            .where("id", "=", assignment.id)
            .executeTakeFirstOrThrow()
        ).status;
      await reads({ status: "authentication-required" });
      const asked = (await store.requests.createHomeAuthRequest({
        callId: `home-auth:${run.id}`,
        originatingThreadId: thread.id,
        requestedBy: f.userId,
        harnessId: "claude",
        harnessInstanceId: account,
        harnessLabel: "Claude Code",
        authReason: "signed-out",
        sourceRunId: run.id,
        waits: true,
      }))!.request;
      const question = async () => (await store.requests.get(asked.id))?.status;
      await store.requests.withdrawEndedWaits();
      expect([await status(), await question()]).toEqual(["open", "pending"]);

      if (end === "stop") {
        const stop = {
          type: "thread.stop",
          idempotencyKey: "stop-signs-in",
          threadId: thread.id,
          requestedBy: f.userId,
          subject: { kind: "person" },
          authoritySource: { kind: "user-session", userId: f.userId },
        } as const;
        const scope = await store.taskStopScope(stop);
        await store.stopTask(stop, new Set(scope.threadIds));
        await store.requests.withdrawEndedWaits();
        expect([await status(), await question()]).toEqual(["cancelled", "cancelled"]);
      } else {
        const goesTo = (harnessInstanceId: typeof account) =>
          database
            .updateTable("threads")
            .set({ harnessInstanceId })
            .where("id", "=", thread.id)
            .execute();
        if (end === "account") {
          const other = await store.createHarnessInstance({
            config: {},
            driverKind: f.harnessInstance.driverKind,
            environmentId: f.environmentId,
            name: "Another account",
            stateKind: "isolated",
          });
          await goesTo(other.id);
          await store.requests.withdrawEndedWaits();
          expect([await status(), await question()]).toEqual(["open", "cancelled"]);
          // It waits for the account it goes to, so only the one it left can be turned off.
          await expect(
            store.updateHarnessInstance({ id: other.id, enabled: false }),
          ).rejects.toThrow("still running work");
          await goesTo(account);
        } else {
          await reads(ready);
          await store.requests.settleHomeAuthForHarness(account, {
            inspectedAt: new Date(Date.now() + 1_000),
          });
          expect([await status(), await question()]).toEqual(["open", "fulfilled"]);
        }
        const { bindingGeneration } = await startPersonalQueuedRunFixture(
          store,
          run.id,
          f.runnerBootId,
        );
        const event = {
          environmentId: f.environmentId,
          bindingGeneration,
          runId: run.id,
          threadId: thread.id,
        };
        for (const next of [
          pendingEvent({
            ...event,
            ordinal: 1,
            type: "assistant.message",
            data: { content: [{ type: "text", text: "Checked" }], messageId: createId("message") },
          }),
          pendingEvent({
            ...event,
            ordinal: 2,
            type: "run.completed",
            data: { status: "completed" },
          }),
        ])
          await store.commitRunnerEvent({
            environmentId: f.environmentId,
            runnerId: f.runnerId,
            runnerBootId: f.runnerBootId,
            event: next,
          });
        expect(await status()).toBe("completed");
      }
      await store.drainAssignmentReturn(assignment.id);
      await store.drainAssignmentReturn(assignment.id);
      expect(await s.returns()).toHaveLength(1);
      expect(
        await database.selectFrom("requestContinuations").select("requestId").execute(),
      ).toEqual([]);
    });

  it("never ends a delegation while anything of a cancelled tree runs, in whatever order it stops", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-cancelled-tree");
    const { f, store, database } = s;
    type Task = Awaited<ReturnType<typeof s.delegate>>;
    const under = (parent: Task, title: string) =>
      s.delegate(title, {
        kind: "run",
        parentRunId: parent.run.id,
        parentThreadId: parent.thread.id,
      });
    const worker = await s.delegate("Plan the release");
    const called = await Promise.all(["one", "two"].map((name) => under(worker, name)));
    const below = await Promise.all(
      called.flatMap((task, index) => ["a", "b"].map((name) => under(task, `${index}-${name}`))),
    );
    await worker.settle("The plan is ready.");
    /** One read, so it can never see half a commit: closed although something of it still runs. */
    const state = async () => {
      const { rows } = await sql<{ status: string; running: number }>`
        with recursive tree(id) as (
          select ${worker.assignment.id}::text union
          select d.id from delegations d join tree on d.parent_assignment_id = tree.id
        )
        select (select status from delegations where id = ${worker.assignment.id}) as status,
          (select count(*)::int from tree join runs on runs.assignment_id = tree.id
            where runs.status in ('queued', 'starting', 'running', 'waiting')) as running
      `.execute(database);
      return rows[0]!;
    };
    let stopping = true;
    const seen: { status: string; running: number }[] = [];
    const watching = (async () => {
      while (stopping) seen.push(await state());
    })();
    const steps = [
      ...called.map(
        (task, index) => () =>
          store
            .cancelAssignment({
              assignmentId: task.assignment.id,
              idempotencyKey: `cancel-tree-${index}`,
              requestedBy: f.userId,
            })
            .catch((error: unknown) => {
              // It and all below it had stopped by themselves first.
              if (!String(error).includes("already finished")) throw error;
            }),
      ),
      ...[...called, ...below].map(
        (task) => () =>
          task.emit({ ordinal: 1, type: "run.interrupted", data: { status: "interrupted" } }),
      ),
      ...Array.from({ length: 6 }, () => () => store.drainPendingAssignmentReturns()),
    ];
    // All at once, begun in another order each time.
    const order = steps
      .map((step) => ({ step, at: Math.random() }))
      .toSorted((one, other) => one.at - other.at);
    await Promise.all(order.map(({ step }) => step()));
    // A helper that stopped by itself tells the worker, which reads that in a Run of its own.
    for (;;) {
      await store.drainPendingAssignmentReturns();
      const next = await database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", worker.thread.id)
        .where("status", "=", "queued")
        .executeTakeFirst();
      if (!next) break;
      const active = await startPersonalQueuedRunFixture(store, next.id);
      await store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerId: f.runnerId,
        runnerBootId: active.runnerBootId,
        event: pendingEvent({
          environmentId: f.environmentId,
          bindingGeneration: active.bindingGeneration,
          runId: next.id,
          threadId: worker.thread.id,
          ordinal: 1,
          type: "run.completed",
          data: { status: "completed" },
        }),
      });
    }
    stopping = false;
    await watching;
    expect(seen.filter(({ status, running }) => status !== "open" && running > 0)).toEqual([]);
    // Nothing runs and nothing is owed: closed, whatever came first.
    expect(await state()).toEqual({ status: "completed", running: 0 });
    await store.drainAssignmentReturn(worker.assignment.id);
    await store.drainAssignmentReturn(worker.assignment.id);
    expect(await s.returns()).toHaveLength(1);
  });

  it("delivers child questions and results to the running assigner across a model change", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-background-child");
    const worker = await wokenWorker(s);
    const child = await s.delegate("Follow-up task", worker.origin);
    await worker.changeNextModel();
    expect(child.assignment).toMatchObject({ parentThreadId: worker.thread.id, status: "open" });
    const requestId = createId("request");
    await child.emit({
      ordinal: 1,
      type: "request.opened",
      data: {
        request: liveRequest({
          harnessInstanceId: child.run.harnessInstanceId,
          id: requestId,
          presentation: {
            kind: "choice",
            options: [{ hint: "confirm", id: "yes", label: "Yes" }],
            title: "Approve the follow-up",
          },
          requestedBy: s.f.userId,
          runId: child.run.id,
          threadId: child.thread.id,
        }),
      },
    });
    await deliverTaskQuestionNotice(s.database, requestId, () => false);
    const notice = await s.database
      .selectFrom("taskQuestionNotices")
      .select("messageId")
      .where("requestId", "=", requestId)
      .executeTakeFirstOrThrow();
    if (!notice.messageId) throw new Error("The question notice has no message");
    await worker.receive(notice.messageId, "Approve the follow-up");
    const next = await s.store.enqueueThreadInput({
      requestedBy: s.f.userId,
      threadId: worker.thread.id,
      idempotencyKey: "follow-up-on-next-model",
      policy: "queue",
      source: { kind: "human" },
      content: [{ type: "text", text: "Check again on the new model" }],
    });
    expect(next.disposition).toBe("pending");

    const { command } = await s.store.enqueueRunnerControl({
      type: "request.respond",
      idempotencyKey: "answer-child-follow-up",
      requestId,
      expectedRevision: (await s.store.requests.revision(requestId))!,
      requestedBy: s.f.userId,
      response: { kind: "choice", optionId: "yes" },
      sealedResponse: sealedTestRequestResponse(),
      runId: child.run.id,
      threadId: child.thread.id,
    });
    await s.store.claimCommand(command.id, "child-answer-dispatcher");
    await s.store.succeedCommand(command.id);
    await child.reply(2, "The child found the answer.");
    await child.emit({ ordinal: 3, type: "run.completed", data: { status: "completed" } });
    await expect(s.store.drainAssignmentReturn(child.assignment.id)).resolves.toBe("settled");
    const returned = await s.database
      .selectFrom("delegations")
      .select(["resultMessageId", "resultStatus"])
      .where("id", "=", child.assignment.id)
      .executeTakeFirstOrThrow();
    expect(returned.resultStatus).toBe("delivered");
    await worker.receive(returned.resultMessageId!, "The child found the answer.");
    await expect(
      s.database
        .selectFrom("threadInputs")
        .select(["state", "runId"])
        .where("messageId", "=", next.message.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ state: "pending", runId: null });
    expect(await worker.assignmentRow()).toMatchObject({
      status: "completed",
      resultText: "The initial answer.",
    });
  });

  it("drains Requests, grants and child Runs when cancellation crosses an early-settled edge", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-background-cancel");
    const ancestor = await s.delegate("Ancestor");
    const worker = await wokenWorker(s, ancestor);
    const child = await s.delegate("Follow-up task", worker.origin);
    const { request } = await worker.ask();
    expect(await s.store.assignmentTreeThreadIds(ancestor.assignment.id)).toEqual(
      [ancestor.thread.id, worker.thread.id, child.thread.id].sort(),
    );
    const cancelled = await s.store.cancelAssignment({
      actorRunId: s.f.run.id,
      assignmentId: ancestor.assignment.id,
      idempotencyKey: "cancel-ancestor",
      requestedBy: s.f.userId,
    });
    expect(cancelled.interruptCommands.map(({ runId }) => runId).sort()).toEqual(
      [ancestor.run.id, worker.run.id, child.run.id].sort(),
    );
    expect(cancelled.revokedGrants.map(({ runId }) => runId)).toContain(worker.run.id);
    expect(await s.store.requests.get(request.id)).toMatchObject({
      status: "cancelled",
      cancellationReason: "source-closed",
    });
    expect(
      (
        await s.database
          .selectFrom("delegations")
          .select("status")
          .where("id", "=", child.assignment.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("cancelled");
    expect(await worker.assignmentRow()).toMatchObject({
      status: "completed",
      cancellationRootId: null,
      resultText: "The initial answer.",
    });
  });

  it("stops the live Run below its parent's early-settled delegation", async ({ storeFixture }) => {
    const s = await deliveryFixture(storeFixture, "return-background-stop");
    const worker = await wokenWorker(s);
    const input = {
      type: "thread.stop",
      idempotencyKey: "stop-background-parent",
      threadId: s.f.thread.id,
      requestedBy: s.f.userId,
      subject: { kind: "person" },
      authoritySource: { kind: "user-session", userId: s.f.userId },
    } as const;
    const scope = await s.store.taskStopScope(input);
    const stopped = await s.store.stopTask(input, new Set(scope.threadIds));
    const interrupt = stopped?.interruptCommands.find(({ runId }) => runId === worker.run.id);
    expect(interrupt).toMatchObject({ status: "pending", type: "run.interrupt" });
    const claim = await s.store.claimCommand(interrupt!.id, "stop-background-worker");
    expect(claim?.command.status).toBe("dispatched");
    expect(claim?.terminalFailure).toBeUndefined();
    await worker.emit({ ordinal: 6, type: "run.interrupted", data: { status: "interrupted" } });
    await expect(
      s.database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", worker.run.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "interrupted" });
    expect(await worker.assignmentRow()).toMatchObject({
      status: "completed",
      resultText: "The initial answer.",
    });
  });
  for (const kind of ["trigger", "watch"] as const) {
    it(`groups ${kind} siblings by their occurrence or observation`, async ({ storeFixture }) => {
      const s = await deliveryFixture(storeFixture, `return-${kind}-groups`, false);
      const occurrence =
        kind === "trigger" ? await s.startTriggerOccurrence(s.f, "return-first") : null;
      const nextOccurrence =
        kind === "trigger" ? await s.startTriggerOccurrence(s.f, "return-next") : null;
      const watch =
        kind === "watch"
          ? await s.triggers.create({
              actorThreadId: null,
              anchorThreadId: s.f.thread.id,
              createdBy: s.f.userId,
              idempotencyKey: "return-watch",
              name: "Watch returns",
              source: {
                kind: "watch",
              },
              script: {
                interpreter: null,

                text: "console.log('ok')",
              },
            })
          : null;
      const watches = watch
        ? await s.triggers.reconcileWatchesForRunner({
            environmentId: s.f.environmentId,
            leaseExpiresAt: new Date(Date.now() + 60_000),
            runnerBootId: s.f.runnerBootId,
            runnerConnectionGeneration: 1,
            runnerId: s.f.runnerId,
          })
        : null;
      const activation = watches?.activations[0]!.activation;
      for (const [index, title] of ["First", "Sibling", "Different source"].entries()) {
        const origin =
          watch && activation
            ? {
                kind: "watch" as const,
                activationId: activation.id,
                observationId: index === 2 ? "next" : "first",
                revisionId: watch.revision.id,
                triggerId: watch.trigger.id,
                parentThreadId: s.f.thread.id,
              }
            : {
                kind: "trigger" as const,
                occurrenceId: (index === 2 ? nextOccurrence! : occurrence!).id,
                parentThreadId: s.f.thread.id,
              };
        const task = await s.delegate(title, origin);
        await task.settle(`${title} result`);
        await s.store.drainAssignmentReturn(task.assignment.id);
      }
      const messages = await s.returns();
      expect(messages).toHaveLength(2);
      expect(JSON.stringify(messages[0]!.content)).toContain("First result");
      expect(JSON.stringify(messages[0]!.content)).toContain("Sibling result");
      expect(JSON.stringify(messages[0]!.content)).not.toContain("Different source result");
      expect(JSON.stringify(messages[1]!.content)).toContain("Different source result");
    });
  }
  it("joins three settled siblings, bounds their notice, and seals it when taken", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "grouped-returns", false);
    const tasks = [];
    const longResult = `Long result ${'🙂"\n'.repeat(20_000)}`;
    for (const title of ["First worker", "Second worker", "Third worker", "Late worker"])
      tasks.push(await s.delegate(title));
    for (const [index, task] of tasks.slice(0, 3).entries()) {
      await task.settle(index === 1 ? longResult : `Result ${index}`);
      await s.store.drainAssignmentReturn(task.assignment.id);
    }
    const messages = await s.returns();
    expect(messages).toHaveLength(1);
    const content = JSON.stringify(messages[0]!.content);
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(64 * 1_024);
    for (const task of tasks.slice(0, 3)) {
      expect(content).toContain(task.thread.title);
      expect(content).toContain(task.assignment.id);
      expect(content).toContain(`Task: ${task.thread.id} · Delegation: ${task.assignment.id}`);
    }
    expect(content).toContain("Result 0");
    expect(content).toContain("Result 2");
    expect(content).toContain("Result shortened");
    expect(content).toContain("opensteer_delegation_status");
    expect(content).toContain("opensteer_task_read");
    expect(content).not.toContain("\ufffd");
    expect((await s.read(tasks[0]!.assignment.id)).result).toBe("Result 0");
    const sealedContent = (await s.returns())[0]!.content;
    expect(Buffer.byteLength(JSON.stringify(sealedContent))).toBeLessThanOrEqual(
      Buffer.byteLength(content),
    );
    expect(JSON.stringify(sealedContent)).not.toContain("Result 0");
    await s.store.commitRunnerEvent({
      environmentId: s.f.environmentId,
      runnerBootId: s.f.runnerBootId,
      runnerId: s.f.runnerId,
      event: pendingEvent({
        bindingGeneration: s.f.bindingGeneration,
        environmentId: s.f.environmentId,
        ordinal: 1,
        runId: s.f.run.id,
        threadId: s.f.thread.id,
        type: "run.completed",
        data: {
          status: "completed",
        },
      }),
    });
    const next = await s.database
      .selectFrom("commands")
      .select(["id", "runId"])
      .where("threadId", "=", s.f.thread.id)
      .where("type", "=", "run.execute")
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await s.store.claimCommand(next.id, "take-grouped-results");
    expect(await s.returns()).toMatchObject([
      {
        state: "claimed",
      },
    ]);
    await tasks[3]!.settle("Late result");
    await s.store.drainAssignmentReturn(tasks[3]!.assignment.id);
    const after = await s.returns();
    expect(after).toHaveLength(2);
    expect(after[0]!.content).toEqual(sealedContent);
    expect(JSON.stringify(after[1]!.content)).toContain("Late result");
    expect((await s.returns())[0]!.content).toEqual(sealedContent);
  });
  it("runs any number of delegations in one chain, and returns every result in messages that fit", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "many-workers", false);
    const workers = 70;
    const assignmentIds: AssignmentId[] = [];
    for (let index = 0; index < workers; index++) {
      // Long names: together they are more than one message holds, even with every result shortened.
      const task = await s.delegate(`${"調".repeat(230)} ${index}`, undefined, `worker-${index}`);
      await task.settle(`Result ${index} ${"x".repeat(1_000)}`);
      await s.store.drainAssignmentReturn(task.assignment.id);
      assignmentIds.push(task.assignment.id);
    }
    // The first Run, then one for each worker, all of the chain the first began.
    const { rows } = await sql<{ runs: number; delegations: number }>`
      select count(*)::int as runs, count(delegations.id)::int as delegations
      from runs left join delegations on delegations.child_run_id = runs.id
      where runs.causal_chain_id = ${s.f.run.causalChainId}`.execute(s.database);
    expect(rows).toEqual([{ runs: workers + 1, delegations: workers }]);

    const messages = (await s.returns()).map(({ content }) => JSON.stringify(content));
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages)
      expect(Buffer.byteLength(message)).toBeLessThanOrEqual(64 * 1_024);
    for (const id of assignmentIds)
      expect(messages.filter((message) => message.includes(`Delegation: ${id}`))).toHaveLength(1);
  }, 180_000);
  it("returns a result all the way up from six levels down", async ({ storeFixture }) => {
    const s = await deliveryFixture(storeFixture, "deep-return", false);
    const tasks = [await s.delegate("Level 1")];
    for (let level = 2; level <= 6; level++) {
      const parent = tasks.at(-1)!;
      tasks.push(
        await s.delegate(`Level ${level}`, {
          kind: "run",
          parentRunId: parent.run.id,
          parentThreadId: parent.thread.id,
        }),
      );
    }
    let answer = "Found at level 6";
    await tasks[5]!.settle(answer);
    await s.store.drainAssignmentReturn(tasks[5]!.assignment.id);
    for (let level = 5; level >= 1; level--) {
      const task = tasks[level - 1]!;
      // Its first Run ends with the result waiting, so the result starts the next one.
      await task.emit({ ordinal: 1, type: "run.completed", data: { status: "completed" } });
      const next = await s.database
        .selectFrom("runs")
        .innerJoin("messages", "messages.id", "runs.seedInputId")
        .select(["runs.id", "runs.assignmentId", "messages.content"])
        .where("runs.threadId", "=", task.thread.id)
        .where("runs.status", "=", "queued")
        .executeTakeFirstOrThrow();
      expect(next.assignmentId).toBe(task.assignment.id);
      expect(JSON.stringify(next.content)).toContain(answer);
      const { bindingGeneration } = await startPersonalQueuedRunFixture(
        s.store,
        next.id,
        s.f.runnerBootId,
      );
      const event = {
        environmentId: s.f.environmentId,
        bindingGeneration,
        runId: next.id,
        threadId: task.thread.id,
      };
      const commit = (detail: Pick<PendingAgentEventV2, "ordinal" | "type" | "data">) =>
        s.store.commitRunnerEvent({
          environmentId: s.f.environmentId,
          runnerBootId: s.f.runnerBootId,
          runnerId: s.f.runnerId,
          event: pendingEvent({ ...event, ...detail } as Parameters<typeof pendingEvent>[0]),
        });
      answer = `Level ${level} heard: ${answer}`;
      await commit({
        ordinal: 1,
        type: "assistant.message",
        data: { content: [{ type: "text", text: answer }], messageId: createId("message") },
      });
      await commit({ ordinal: 2, type: "run.completed", data: { status: "completed" } });
      await s.store.drainAssignmentReturn(task.assignment.id);
    }
    const returned = await s.returns();
    expect(returned).toHaveLength(1);
    expect(JSON.stringify(returned[0]!.content)).toContain(
      "Level 1 heard: Level 2 heard: Level 3 heard: Level 4 heard: Level 5 heard: Found at level 6",
    );
  }, 60_000);
  it("keeps every result when sibling returns race, and reading removes only its member", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-races", false);
    const a = await s.delegate("First result");
    const b = await s.delegate("Second result");
    await a.settle("Answer A");
    await b.settle("Answer B");
    await s.race(
      () => s.store.drainAssignmentReturn(a.assignment.id),
      () => s.store.drainAssignmentReturn(b.assignment.id),
    );
    expect(await s.returns()).toHaveLength(1);
    const c = await s.delegate("Third result");
    await c.settle("Answer C");
    await s.race(
      () => s.read(a.assignment.id),
      () => s.store.drainAssignmentReturn(c.assignment.id),
    );
    const messages = await s.returns();
    expect(messages).toHaveLength(1);
    expect(JSON.stringify(messages[0]!.content)).not.toContain("Answer A");
    expect(JSON.stringify(messages[0]!.content)).toContain("Answer B");
    expect(JSON.stringify(messages[0]!.content)).toContain("Answer C");
    expect((await s.read(a.assignment.id)).result).toBe("Answer A");
    expect((await s.read(b.assignment.id)).result).toBe("Answer B");
    expect(await s.returns()).toHaveLength(1);
    expect((await s.read(c.assignment.id)).result).toBe("Answer C");
    expect(await s.returns()).toEqual([]);
    const rows = await s.database
      .selectFrom("delegations")
      .select(["resultMessageId", "resultReason"])
      .where("id", "in", [a.assignment.id, b.assignment.id, c.assignment.id])
      .execute();
    expect(new Set(rows.map(({ resultMessageId }) => resultMessageId)).size).toBe(1);
    expect(rows.every(({ resultReason }) => resultReason === "read-by-assigner")).toBe(true);
    const d = await s.delegate("Concurrent settlement D");
    const e = await s.delegate("Concurrent settlement E");
    await s.race(
      () => d.settle("Answer D"),
      () => e.settle("Answer E"),
    );
    await Promise.all([
      s.store.drainAssignmentReturn(d.assignment.id),
      s.store.drainAssignmentReturn(e.assignment.id),
    ]);
    expect(await s.returns()).toHaveLength(1);
    const f = await s.delegate("Settlement against read");
    let resultRead: string | null | undefined;
    await s.race(
      () => f.settle("Answer F"),
      async () => {
        resultRead = (await s.read(f.assignment.id)).result;
      },
    );
    await s.store.drainAssignmentReturn(f.assignment.id);
    const remaining = await s.returns();
    expect(remaining).toHaveLength(1);
    const text = JSON.stringify(remaining[0]!.content);
    expect(text).toContain("Answer D");
    expect(text).toContain("Answer E");
    expect([null, "Answer F"]).toContain(resultRead);
    expect(text.split("Answer F")).toHaveLength(resultRead === "Answer F" ? 1 : 2);
  });

  it("holds a result for concurrent live waits and returns it once after their last release", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-waits");
    const task = await s.delegate("Waited task");
    const waitId = (await s.begin(task.assignment.id))!;
    const otherId = (await s.begin(task.assignment.id))!;
    await task.settle("Waited result");
    // Held, not settled: the return owner must stay armed until the wait ends.
    await expect(s.store.drainAssignmentReturn(task.assignment.id)).resolves.toBe("held");
    const drained = await s.store.drainPendingAssignmentReturns();
    expect(drained).toMatchObject({ held: 1, settled: 0, failures: [], waiting: 0 });
    // The hold's end as the delivery transaction saw it, not filtered by a later clock.
    const stored = await s.database
      .selectFrom("delegations")
      .select("resultWaits")
      .where("id", "=", task.assignment.id)
      .executeTakeFirstOrThrow();
    expect(drained.heldUntil!.getTime()).toBe(
      Math.min(...stored.resultWaits.map(({ expiresAt }) => expiresAt)),
    );
    expect(await s.returns()).toEqual([]);
    await endAssignmentResultWait(s.database, {
      assignmentId: task.assignment.id,
      waitId,
    });
    expect(await s.returns()).toEqual([]);
    await endAssignmentResultWait(s.database, {
      assignmentId: task.assignment.id,
      waitId: otherId,
    });
    await s.store.drainPendingAssignmentReturns();
    await endAssignmentResultWait(s.database, {
      assignmentId: task.assignment.id,
      waitId: otherId,
    });
    expect(await s.returns()).toHaveLength(1);
  });
  it("shows a delegate settlement without exposing its model continuation", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-history");
    const task = await s.delegate("Sales Agent");
    await s.database
      .updateTable("delegations")
      .set({ objective: "Inspect the available integrations." })
      .where("id", "=", task.assignment.id)
      .executeTakeFirstOrThrow();
    await task.settle("Inspection complete.");
    await s.store.drainAssignmentReturn(task.assignment.id);
    const [result] = await s.returns();
    if (!result) throw new Error("Expected the model's continuation");
    const read = {
      viewerId: s.f.userId,
      scope: { kind: "thread", threadId: s.f.thread.id } as const,
    };
    const page = await readTranscriptPage(s.database, read);
    if (page.kind !== "page") throw new Error("Expected parent history");
    expect(page.items.filter((item) => item.kind === "assignment")).toEqual([
      expect.objectContaining({
        id: `delegation:${task.assignment.id}`,
        delegationId: task.assignment.id,
        runId: s.f.run.id,
        view: { title: "Sales Agent", status: "completed", preview: "Inspection complete." },
        assignment: expect.objectContaining({
          status: "completed",
          returnStatus: "delivered",
          initialRunId: task.run.id,
          workerThread: expect.objectContaining({ title: "Sales Agent", id: task.thread.id }),
          objectivePreview: "Inspect the available integrations.",
          resultPreview: "Inspection complete.",
        }),
      }),
    ]);
    expect(page.items.map(({ id }) => id)).not.toContain(result.id);
    expect(await readTranscriptItem(s.database, { ...read, itemId: result.id })).toEqual({
      kind: "unavailable",
    });
  });
  for (const ending of ["restart", "deadline", "run-end"] as const) {
    it(`recovers exactly one return when a persistent wait ends by ${ending}`, async ({
      storeFixture,
    }) => {
      const s = await deliveryFixture(storeFixture, `return-${ending}`);
      const task = await s.delegate("Waiting task");
      await s.begin(task.assignment.id);
      await task.settle("Recovered result");
      await s.store.drainPendingAssignmentReturns();
      expect(await s.returns()).toEqual([]);
      if (ending === "restart") await recoverAssignmentResultWaits(s.database);
      else if (ending === "deadline") {
        await sql`update delegations set result_waits = (
          select jsonb_agg(jsonb_set(wait, '{expiresAt}', '0')) from jsonb_array_elements(result_waits) wait
        ) where id = ${task.assignment.id}`.execute(s.database);
      } else {
        await s.store.commitRunnerEvent({
          environmentId: s.f.environmentId,
          runnerBootId: s.f.runnerBootId,
          runnerId: s.f.runnerId,
          event: pendingEvent({
            bindingGeneration: s.f.bindingGeneration,
            environmentId: s.f.environmentId,
            ordinal: 1,
            runId: s.f.run.id,
            threadId: s.f.thread.id,
            type: "run.completed",
            data: {
              status: "completed",
            },
          }),
        });
      }
      await s.store.drainPendingAssignmentReturns();
      await s.store.drainPendingAssignmentReturns();
      expect(await s.returns()).toHaveLength(1);
      expect(JSON.stringify((await s.returns())[0]!.content)).toContain("Recovered result");
    });
  }

  // Stop holds an ordinary task's queue, and with it what the stopped subtask came to. A chat's
  // queue goes on, so there the same news must not start what the person has just stopped.
  it.for([false, true])(
    "does not go on after Stop with a subtask's end (chat: %s)",
    async (chat, { storeFixture }) => {
      const s = await deliveryFixture(storeFixture, `stop-${chat}`);
      const { environmentId, runnerBootId, runnerId, userId } = s.f;
      const threadId = s.f.thread.id;
      if (chat)
        await s.store.setThreadChat({
          threadId,
          requestedBy: userId,
          chat: true,
          idempotencyKey: "chat",
        });
      const child = await s.delegate("Research the trip");
      const stop = {
        type: "thread.stop" as const,
        idempotencyKey: "stop",
        threadId,
        requestedBy: userId,
        subject: { kind: "person" as const },
        authoritySource: { kind: "user-session" as const, userId },
      };
      const { threadIds } = await s.store.taskStopScope(stop);
      const { interruptCommands } = (await s.store.stopTask(stop, new Set(threadIds)))!;
      for (const { id } of interruptCommands) await s.store.claimCommand(id, `claim-${id}`);
      const ordinal = async (runId: RunId) =>
        (
          await s.database
            .selectFrom("runs")
            .select("nextRunnerOrdinal")
            .where("id", "=", runId)
            .executeTakeFirstOrThrow()
        ).nextRunnerOrdinal;
      const interrupted = {
        type: "run.interrupted" as const,
        data: { status: "interrupted" as const },
      };
      await s.store.commitRunnerEvent({
        environmentId,
        runnerBootId,
        runnerId,
        event: pendingEvent({
          environmentId,
          threadId,
          runId: s.f.run.id,
          bindingGeneration: s.f.bindingGeneration,
          ordinal: await ordinal(s.f.run.id),
          ...interrupted,
        }),
      });
      await child.emit({ ordinal: await ordinal(child.run.id), ...interrupted });
      await s.store.drainPendingAssignmentReturns();
      const runs = await s.database
        .selectFrom("runs")
        .select("status")
        .where("threadId", "=", threadId)
        .execute();
      expect(runs).toEqual([{ status: "interrupted" }]);
      // It still hears of it, with its next turn.
      if (chat) expect(await s.returns()).toMatchObject([{ policy: "report" }]);
    },
  );

  it.for([
    ["at-work", "is still at work", "two levels"],
    ["answered", "has just answered", "two levels"],
    ["at-work", "is still at work", "three levels"],
    ["answered", "has just answered", "three levels"],
  ] as const)(
    "starts nothing again $2 down after a Stop from a linked chat (the helper $1), and hands out new work after it",
    async ([helperState, , depth], { storeFixture }) => {
      const s = await deliveryFixture(
        storeFixture,
        `linked-chat-stop-${helperState}-${depth.slice(0, 3)}`,
      );
      const { environmentId, runnerBootId, runnerId, userId } = s.f;
      const task = s.f.thread.id;
      let origin: Parameters<typeof s.delegate>[1];
      let laterTurn: { bindingGeneration: number; runId: RunId; threadId: ThreadId } | undefined;
      if (depth === "three levels") {
        // A later turn of a worker whose own assignment is over hands out the work, so that
        // assignment isn't named as the one above.
        const lead = await s.delegate("Run the launch");
        await lead.settle("The launch is planned.");
        await s.store.enqueueThreadInput({
          requestedBy: userId,
          threadId: lead.thread.id,
          idempotencyKey: "later-turn",
          policy: "queue",
          source: { kind: "human" },
          content: [{ type: "text", text: "Have the release planned, too" }],
        });
        const later = await s.database
          .selectFrom("runs")
          .select("id")
          .where("threadId", "=", lead.thread.id)
          .where("status", "=", "queued")
          .executeTakeFirstOrThrow();
        const { bindingGeneration } = await startPersonalQueuedRunFixture(
          s.store,
          later.id,
          runnerBootId,
        );
        origin = { kind: "run", parentRunId: later.id, parentThreadId: lead.thread.id };
        laterTurn = { bindingGeneration, runId: later.id, threadId: lead.thread.id };
      }
      const worker = await s.delegate("Plan the release", origin);
      const helper = await s.delegate("Check the licences", {
        kind: "run",
        parentRunId: worker.run.id,
        parentThreadId: worker.thread.id,
      });
      // Nobody above the helper has anything to do until it answers.
      await worker.settle("Waiting for the licences.");
      if (laterTurn)
        await s.store.commitRunnerEvent({
          environmentId,
          runnerBootId,
          runnerId,
          event: pendingEvent({
            environmentId,
            ...laterTurn,
            ordinal: 1,
            type: "run.completed",
            data: { status: "completed" },
          }),
        });
      if (helperState === "answered") await helper.settle("All licences are fine.");
      const stop = {
        type: "thread.stop" as const,
        idempotencyKey: "stop",
        threadId: task,
        requestedBy: userId,
        subject: { kind: "person" as const },
        authoritySource: {
          kind: "mcp" as const,
          callerKind: "connection" as const,
          callerKey: "connection:linked-chat",
          chat: { occurredAt: new Date().toISOString() },
        },
      };
      const { threadIds } = await s.store.taskStopScope(stop);
      expect(threadIds).toEqual(expect.arrayContaining([task, worker.thread.id]));
      const { interruptCommands } = (await s.store.stopTask(stop, new Set(threadIds)))!;
      for (const { id } of interruptCommands) await s.store.claimCommand(id, `claim-${id}`);
      const interrupted = {
        type: "run.interrupted" as const,
        data: { status: "interrupted" as const },
      };
      const ordinal = async (runId: RunId) =>
        (
          await s.database
            .selectFrom("runs")
            .select("nextRunnerOrdinal")
            .where("id", "=", runId)
            .executeTakeFirstOrThrow()
        ).nextRunnerOrdinal;
      await s.store.commitRunnerEvent({
        environmentId,
        runnerBootId,
        runnerId,
        event: pendingEvent({
          environmentId,
          threadId: task,
          runId: s.f.run.id,
          bindingGeneration: s.f.bindingGeneration,
          ordinal: await ordinal(s.f.run.id),
          ...interrupted,
        }),
      });
      if (helperState === "at-work")
        await helper.emit({ ordinal: await ordinal(helper.run.id), ...interrupted });
      const queued = async () =>
        (
          await s.database
            .selectFrom("runs")
            .select(["id", "threadId"])
            .where("threadId", "in", threadIds)
            .where("status", "in", ["queued", "starting", "running", "waiting"])
            .execute()
        ).map(({ id, threadId }) => ({ id, threadId }));
      await s.store.drainPendingAssignmentReturns();
      await s.store.drainPendingAssignmentReturns();
      expect(await queued()).toEqual([]);

      // The person's next message goes on, and so does whatever it hands to the same worker.
      await s.store.enqueueThreadInput({
        requestedBy: userId,
        threadId: task,
        idempotencyKey: "go-on",
        policy: "queue",
        source: { kind: "human" },
        content: [{ type: "text", text: "Only the plan, please" }],
      });
      const [next] = await queued();
      expect(await queued()).toEqual([{ id: next!.id, threadId: task }]);
      await startPersonalQueuedRunFixture(s.store, next!.id, runnerBootId);
      await s.store.enqueueThreadInput({
        requestedBy: userId,
        threadId: worker.thread.id,
        idempotencyKey: "new-work",
        policy: "queue",
        source: { kind: "agent", runId: next!.id },
        content: [{ type: "text", text: "Write the plan without the licences" }],
      });
      expect((await queued()).map(({ threadId }) => threadId).sort()).toEqual(
        [task, worker.thread.id].sort(),
      );
    },
  );

  it("dates a Stop and a hand-out when they are made, however long they waited their turn", async ({
    storeFixture,
  }) => {
    // Which of the two came first decides whether a result may start its task again.
    const s = await deliveryFixture(storeFixture, "waited");
    const { userId } = s.f;
    const now = async () =>
      (await sql<{ at: Date }>`select clock_timestamp() as at`.execute(s.database)).rows[0]!.at;
    /** `write` begins and then waits. What it writes is later than the time this returns. */
    const waiting = async <T>(key: string, write: () => Promise<T>) => {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const blocker = s.database.transaction().execute(async (tx) => {
        await lockCommandIdempotency(tx, userId, key);
        held.resolve();
        await byDeadline(release.promise, "It was never let go on");
      });
      await byDeadline(held.promise, "Its turn was never taken");
      const written = write();
      void written.catch(() => {});
      try {
        await vi.waitFor(async () => {
          const { rows } = await sql`select 1 from pg_stat_activity
            where datname = current_database() and wait_event = 'advisory'`.execute(s.database);
          expect(rows).not.toEqual([]);
        });
        const since = await now();
        release.resolve();
        return { since, value: await written };
      } finally {
        release.resolve();
        await Promise.allSettled([blocker, written]);
      }
    };

    const early: string[] = [];
    const handedOut = await waiting("waited-Plan the release", () =>
      s.delegate("Plan the release"),
    );
    if (Date.parse(handedOut.value.assignment.createdAt) < handedOut.since.getTime())
      early.push("hand-out");

    const stop = {
      type: "thread.stop" as const,
      idempotencyKey: "stop",
      threadId: s.f.thread.id,
      requestedBy: userId,
      subject: { kind: "person" as const },
      authoritySource: { kind: "user-session" as const, userId },
    };
    const { threadIds } = await s.store.taskStopScope(stop);
    const { since } = await waiting("stop", () => s.store.stopTask(stop, new Set(threadIds)));
    const stops = await s.database
      .selectFrom("commands")
      .select(["threadId", "createdAt"])
      .where("type", "=", "thread.stop")
      .execute();
    expect(stops.map(({ threadId }) => threadId).sort()).toEqual([...threadIds].sort());
    for (const { createdAt, threadId } of stops)
      if (createdAt < since) early.push(threadId === stop.threadId ? "Stop" : "Stop at a worker");
    expect(early).toEqual([]);
  });

  it("goes on in a chat when a subtask is cut short by anything but Stop", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "cut-short");
    await s.store.setThreadChat({
      threadId: s.f.thread.id,
      requestedBy: s.f.userId,
      chat: true,
      idempotencyKey: "chat",
    });
    const child = await s.delegate("Research the trip");
    const { nextRunnerOrdinal: ordinal } = await s.database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", child.run.id)
      .executeTakeFirstOrThrow();
    await child.emit({
      ordinal,
      type: "run.interrupted",
      data: { status: "interrupted", cause: "engine-retired" },
    });
    await s.store.drainPendingAssignmentReturns();
    expect(await s.returns()).toMatchObject([{ policy: "queue" }]);
  });
});
