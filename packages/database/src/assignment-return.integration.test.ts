import { cancelAssignmentInTransaction } from "./assignment-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { readTranscriptItem, readTranscriptPage } from "./personal-sync-store.js";
import { lockPersonalSyncState } from "./personal-transaction.js";
import { createId, type AssignmentId } from "@opensteer/core";
import type { PendingAgentEventV2 } from "@opensteer/protocol";

import { withTimeout } from "@opensteer/shared/withTimeout";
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
async function deliveryFixture(storeFixture: StoreFixture, suffix: string) {
  const { store, database } = storeFixture;
  const f = await storeFixture.startRunFixture(suffix);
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
  ) => {
    const task = await store.delegateThread({
      accessMode: f.thread.accessMode,
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: `${suffix}-${title}`,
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
    await store.claimCommand(task.command.id, `${suffix}-${title}-dispatcher`);
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: f.harnessInstance.id,
      leaseTokenHash: `${suffix}-${title}-lease`,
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
  for (const kind of ["trigger", "watch"] as const) {
    it(`groups ${kind} siblings by their occurrence or observation`, async ({ storeFixture }) => {
      const s = await deliveryFixture(storeFixture, `return-${kind}-groups`);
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
    const s = await deliveryFixture(storeFixture, "grouped-returns");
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
  it("keeps every result when sibling returns race, and reading removes only its member", async ({
    storeFixture,
  }) => {
    const s = await deliveryFixture(storeFixture, "return-races");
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
});
