import { createId, type MessageId } from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { NotificationStore } from "./notification-store.js";
import { readTranscriptPage } from "./personal-sync-store.js";
import { runAnswers, runReply } from "./run-reply.js";
import {
  describeStore,
  pendingEvent,
  testContinuationIdentity,
  testMessagingRunnerId,
  testModelSelection,
} from "./store.integration.test-support.js";

const longReport = [
  "Across recent X threads, builders split writing and reviewing across different model families to break self-preference bias and shared blind spots.",
  "",
  "1. Cross-model builder plus adversarial critic: pair two separate model families so the reviewer actively hunts for edge cases.",
  "2. Parallel councils plus blind peer review: fan a prompt out to multiple models and synthesize disagreements cleanly.",
  "3. Isolated worktrees per worker: keep file edits disjoint and merge only after blind cross-model verification.",
].join("\n");

const revisedReport = [
  "Across recent X threads, builders split writing and reviewing across different model families to break self-preference bias and shared blind spots.",
  "",
  "1. Cross-model builder plus adversarial critic: pair two separate model families so the reviewer actively hunts for edge cases.",
  "2. Parallel councils plus blind peer review: fan a prompt out to multiple models and synthesize disagreements cleanly.",
  "3. Isolated worktrees per worker: keep file edits disjoint and merge only after blind cross-model verification and tests.",
].join("\n");

describeStore("message phase promotion and multi-answer delivery", (it) => {
  it("promotes assistant.message.phase in place without bumping messages.revision or moving transcript position", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture("phase-promote");
    const firstId = createId("message");
    const secondId = createId("message");
    const unknownId = createId("message");

    const commit = (
      ordinal: number,
      event:
        | { readonly type: "run.started"; readonly data: { readonly status: "running" } }
        | {
            readonly type: "assistant.message";
            readonly data: {
              readonly content: readonly { readonly type: "text"; readonly text: string }[];
              readonly messageId: MessageId;
              readonly phase?: "commentary" | "partial_answer" | "final_answer";
            };
          }
        | {
            readonly type: "assistant.message.phase";
            readonly data: { readonly messageId: MessageId; readonly phase: "final_answer" };
          }
        | { readonly type: "run.completed"; readonly data: { readonly status: "completed" } },
    ) =>
      store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          runId: f.run.id,
          threadId: f.thread.id,
          ordinal,
          ...event,
        }),
      });

    await commit(1, {
      type: "assistant.message",
      data: { messageId: firstId, content: [{ type: "text", text: longReport }] },
    });

    const beforeRow = await database
      .selectFrom("messages")
      .select(["phase", "revision"])
      .where("id", "=", firstId)
      .executeTakeFirstOrThrow();
    const beforeItem = await database
      .selectFrom("transcriptItems")
      .select(["position", "view"])
      .where("messageId", "=", firstId)
      .executeTakeFirstOrThrow();
    expect(beforeRow.phase).toBeNull();

    await commit(2, {
      type: "assistant.message.phase",
      data: { messageId: firstId, phase: "final_answer" },
    });
    // Idempotent second promotion + unknown messageId no-op.
    await commit(3, {
      type: "assistant.message.phase",
      data: { messageId: firstId, phase: "final_answer" },
    });
    await commit(4, {
      type: "assistant.message.phase",
      data: { messageId: unknownId, phase: "final_answer" },
    });
    await commit(5, {
      type: "assistant.message",
      data: {
        messageId: secondId,
        content: [{ type: "text", text: "Double checked every link above." }],
        phase: "commentary",
      },
    });
    await commit(6, { type: "run.completed", data: { status: "completed" } });

    const afterRow = await database
      .selectFrom("messages")
      .select(["phase", "revision"])
      .where("id", "=", firstId)
      .executeTakeFirstOrThrow();
    const afterItem = await database
      .selectFrom("transcriptItems")
      .select(["position", "view"])
      .where("messageId", "=", firstId)
      .executeTakeFirstOrThrow();
    expect(afterRow.phase).toBe("final_answer");
    expect(afterRow.revision).toBe(beforeRow.revision);
    expect(afterItem.position).toBe(beforeItem.position);
    expect(afterItem.view.phase).toBe("final_answer");

    const page = await readTranscriptPage(database, {
      viewerId: f.userId,
      scope: { kind: "thread", threadId: f.thread.id },
      limit: 20,
    });
    if (page.kind !== "page") throw new Error("Expected transcript page");
    const messageItems = page.items.filter((item) => item.kind === "message");
    expect(messageItems.find((item) => item.messageId === firstId)?.phase).toBe("final_answer");
    expect(messageItems.find((item) => item.messageId === secondId)?.phase).toBe("commentary");

    const { answers, terminal } = await database.transaction().execute(async (tx) => ({
      answers: await runAnswers(tx, { id: f.run.id, threadId: f.thread.id }),
      terminal: await runReply(tx, { id: f.run.id, threadId: f.thread.id }),
    }));
    expect(terminal?.id).toBe(secondId);
    expect(answers.map((entry) => entry.id)).toEqual([firstId, secondId]);
  });

  it("handles housekeeping tools, real-work failure endings, rewrites, steers, and missing tool evidence in runAnswers", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;

    // 1. Real work between an explicit final and a short failure note keeps BOTH messages.
    const f1 = await storeFixture.startRunFixture("answers-real-work");
    const emit1 = (ordinal: number, type: string, data: Record<string, unknown>) =>
      store.commitRunnerEvent({
        environmentId: f1.environmentId,
        runnerBootId: f1.runnerBootId,
        runnerId: f1.runnerId,
        event: pendingEvent({
          bindingGeneration: f1.bindingGeneration,
          environmentId: f1.environmentId,
          runId: f1.run.id,
          threadId: f1.thread.id,
          ordinal,
          type: type as never,
          data: data as never,
        }),
      });
    const reportId = createId("message");
    const failNoteId = createId("message");
    await emit1(1, "assistant.message", {
      messageId: reportId,
      content: [{ type: "text", text: longReport }],
      phase: "final_answer",
    });
    await emit1(2, "tool.started", {
      callId: "shell-1",
      arguments: { command: "deploy.sh" },
      tool: { namespace: "codex", name: "shell" },
    });
    await emit1(3, "tool.completed", {
      callId: "shell-1",
      isError: true,
      output: { text: "exit 1" },
    });
    await emit1(4, "assistant.message", {
      messageId: failNoteId,
      content: [{ type: "text", text: "The deploy failed, so nothing was published." }],
    });
    await emit1(5, "run.completed", { status: "completed" });

    const realWorkAnswers = await database
      .transaction()
      .execute((tx) => runAnswers(tx, { id: f1.run.id, threadId: f1.thread.id }));
    expect(realWorkAnswers.map((m) => m.id)).toEqual([reportId, failNoteId]);

    // 2. Full rewrite suppresses the duplicate earlier draft.
    const f2 = await storeFixture.startRunFixture("answers-rewrite");
    const emit2 = (ordinal: number, type: string, data: Record<string, unknown>) =>
      store.commitRunnerEvent({
        environmentId: f2.environmentId,
        runnerBootId: f2.runnerBootId,
        runnerId: f2.runnerId,
        event: pendingEvent({
          bindingGeneration: f2.bindingGeneration,
          environmentId: f2.environmentId,
          runId: f2.run.id,
          threadId: f2.thread.id,
          ordinal,
          type: type as never,
          data: data as never,
        }),
      });
    const draft1 = createId("message");
    const draft2 = createId("message");
    await emit2(1, "assistant.message", {
      messageId: draft1,
      content: [{ type: "text", text: longReport }],
      phase: "final_answer",
    });
    await emit2(2, "assistant.message", {
      messageId: draft2,
      content: [{ type: "text", text: revisedReport }],
    });
    await emit2(3, "run.completed", { status: "completed" });
    const rewriteAnswers = await database
      .transaction()
      .execute((tx) => runAnswers(tx, { id: f2.run.id, threadId: f2.thread.id }));
    expect(rewriteAnswers.map((m) => m.id)).toEqual([draft2]);

    // 3. Steer resets the stretch boundary, and missing transcript_items disables the thin heuristic.
    const f3 = await storeFixture.startRunFixture("answers-steer-and-no-tools");
    const emit3 = (ordinal: number, type: string, data: Record<string, unknown>) =>
      store.commitRunnerEvent({
        environmentId: f3.environmentId,
        runnerBootId: f3.runnerBootId,
        runnerId: f3.runnerId,
        event: pendingEvent({
          bindingGeneration: f3.bindingGeneration,
          environmentId: f3.environmentId,
          runId: f3.run.id,
          threadId: f3.thread.id,
          ordinal,
          type: type as never,
          data: data as never,
        }),
      });
    const preSteer = createId("message");
    const postSteer1 = createId("message");
    const postSteer2 = createId("message");
    await emit3(1, "assistant.message", {
      messageId: preSteer,
      content: [{ type: "text", text: longReport }],
      phase: "final_answer",
    });
    // Insert a non-assistant steer message in the same Run.
    const steerId = createId("message");
    const runRow = await database
      .selectFrom("runs")
      .select("actorPrincipalId")
      .where("id", "=", f3.run.id)
      .executeTakeFirstOrThrow();
    const { nextMessageSequence } = await database
      .updateTable("threads")
      .set({ nextMessageSequence: sql<string>`next_message_sequence + 1` })
      .where("id", "=", f3.thread.id)
      .returning(sql<string>`(next_message_sequence - 1)::text`.as("nextMessageSequence"))
      .executeTakeFirstOrThrow();
    await database
      .insertInto("messages")
      .values({
        id: steerId,
        threadId: f3.thread.id,
        runId: f3.run.id,
        actorPrincipalId: runRow.actorPrincipalId,
        kind: "input",
        sequence: nextMessageSequence,
        author: sql`${JSON.stringify({ kind: "human", userId: f3.userId })}::jsonb`,
        content: sql`${JSON.stringify([{ type: "text", text: "Also close the tab." }])}::jsonb`,
        published: true,
      })
      .execute();
    await emit3(2, "assistant.message", {
      messageId: postSteer1,
      content: [{ type: "text", text: longReport }],
    });
    await emit3(3, "tool.started", {
      callId: "close-1",
      arguments: {},
      tool: { namespace: "opensteer", name: "tab_close" },
    });
    await emit3(4, "tool.completed", {
      callId: "close-1",
      isError: false,
      output: { text: "closed" },
    });
    await emit3(5, "assistant.message", {
      messageId: postSteer2,
      content: [{ type: "text", text: "Closed the tab." }],
    });
    await emit3(6, "run.completed", { status: "completed" });

    const postSteerAnswers = await database
      .transaction()
      .execute((tx) => runAnswers(tx, { id: f3.run.id, threadId: f3.thread.id }));
    expect(postSteerAnswers.map((m) => m.id)).toEqual([postSteer1, postSteer2]);

    // Removing transcript_items removes tool evidence -> thin heuristic stays off!
    await database.deleteFrom("transcriptItems").where("runId", "=", f3.run.id).execute();
    const noToolEvidence = await database
      .transaction()
      .execute((tx) => runAnswers(tx, { id: f3.run.id, threadId: f3.thread.id }));
    expect(noToolEvidence.map((m) => m.id)).toEqual([postSteer2]);

    // 4. Long stretch (>64 assistant messages) still retains earlier explicit final_answer rows.
    const f4 = await storeFixture.startRunFixture("answers-long-stretch");
    const emit4 = (ordinal: number, type: string, data: Record<string, unknown>) =>
      store.commitRunnerEvent({
        environmentId: f4.environmentId,
        runnerBootId: f4.runnerBootId,
        runnerId: f4.runnerId,
        event: pendingEvent({
          bindingGeneration: f4.bindingGeneration,
          environmentId: f4.environmentId,
          runId: f4.run.id,
          threadId: f4.thread.id,
          ordinal,
          type: type as never,
          data: data as never,
        }),
      });
    const earlyFinal = createId("message");
    await emit4(1, "assistant.message", {
      messageId: earlyFinal,
      content: [{ type: "text", text: longReport }],
      phase: "final_answer",
    });
    for (let i = 0; i < 65; i += 1) {
      await emit4(2 + i, "assistant.message", {
        messageId: createId("message"),
        content: [{ type: "text", text: `Interim step ${i}` }],
        phase: "commentary",
      });
    }
    const longEnd = createId("message");
    await emit4(67, "assistant.message", {
      messageId: longEnd,
      content: [{ type: "text", text: "Finished all follow-up checks." }],
    });
    await emit4(68, "run.completed", { status: "completed" });
    const longStretchAnswers = await database
      .transaction()
      .execute((tx) => runAnswers(tx, { id: f4.run.id, threadId: f4.thread.id }));
    expect(longStretchAnswers.map((m) => m.id)).toEqual([earlyFinal, longEnd]);
  });

  it("delivers all retained answers to channels across background and completion without repeats", async ({
    storeFixture,
  }) => {
    const { database, store, createChannelDeliveryFixture, enqueueHumanTrigger } = storeFixture;
    const channel = await createChannelDeliveryFixture("multi-answer-channel");
    const base = channel.fixture;
    const turn = await enqueueHumanTrigger({
      content: [{ type: "text", text: "Research this" }],
      idempotencyKey: "multi-answer-channel-seed",
      requestedBy: base.userId,
      threadId: base.thread.id,
    });
    await store.claimCommand(turn.command.id, "multi-answer-channel-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: base.harnessInstance.id,
      leaseTokenHash: "multi-answer-channel-lease",
      runnerBootId: "multi-answer-channel-boot",
      runnerId: base.runnerId,
      runId: turn.run.id,
      threadId: base.thread.id,
    });
    await database
      .updateTable("runs")
      .set({
        replyTarget: sql`${JSON.stringify({
          kind: "channel",
          conversationId: channel.conversationId,
        })}::jsonb`,
      })
      .where("id", "=", turn.run.id)
      .execute();

    const emit = (ordinal: number, type: string, data: Record<string, unknown>) =>
      store.commitRunnerEvent({
        environmentId: base.environmentId,
        runnerBootId: "multi-answer-channel-boot",
        runnerId: base.runnerId,
        event: pendingEvent({
          bindingGeneration: binding.bindingGeneration,
          environmentId: base.environmentId,
          runId: turn.run.id,
          threadId: base.thread.id,
          ordinal,
          type: type as never,
          data: data as never,
        }),
      });

    const firstId = createId("message");
    const secondId = createId("message");
    const thirdId = createId("message");
    const multiPartReport = `${longReport}\n\n${"Paragraph detail for split check. ".repeat(160)}`;
    await emit(0, "run.started", { status: "running" });
    await emit(1, "assistant.message", {
      messageId: firstId,
      content: [{ type: "text", text: multiPartReport }],
      phase: "final_answer",
    });
    await emit(2, "assistant.message", {
      messageId: secondId,
      content: [{ type: "text", text: "Double checked the links." }],
    });
    await emit(3, "run.phase", { phase: "background" });

    // Claim via ChannelStore to verify worker lane order: every part of Answer 1 claims BEFORE Answer 2.
    const workerId = testMessagingRunnerId;
    const partById = new Map(
      (
        await database
          .selectFrom("bridgeDeliveries")
          .select(["id", "part"])
          .where("conversationId", "=", channel.conversationId)
          .execute()
      ).map((row) => [row.id, row.part]),
    );
    const claimed: { messageId: MessageId | null; part: number }[] = [];
    for (;;) {
      const next = await channel.channels.claimDelivery(workerId);
      if (!next) break;
      claimed.push({ messageId: next.delivery.messageId, part: partById.get(next.delivery.id)! });
      await channel.channels.startDeliveryAttempt(next.delivery.id, next.claimToken);
      await channel.channels.finishDelivery({
        claimToken: next.claimToken,
        deliveryId: next.delivery.id,
        outcome: "sent",
      });
    }
    expect(claimed.length).toBeGreaterThanOrEqual(3);
    expect(claimed.slice(0, -1).every((row) => row.messageId === firstId)).toBe(true);
    expect(claimed.slice(0, -1).map((row) => row.part)).toEqual(
      Array.from({ length: claimed.length - 1 }, (_, i) => i),
    );
    expect(claimed.at(-1)).toEqual({ messageId: secondId, part: 0 });

    const runMid = await database
      .selectFrom("runs")
      .select("turnReplyMessageId")
      .where("id", "=", turn.run.id)
      .executeTakeFirstOrThrow();
    expect(runMid.turnReplyMessageId).toBe(secondId);

    // Later foreground turn adds a third note before completing: only the new message is enqueued.
    await emit(4, "run.phase", { phase: "turn" });
    await emit(5, "assistant.message", {
      messageId: thirdId,
      content: [{ type: "text", text: "Background check finished too." }],
    });
    await emit(6, "run.completed", { status: "completed" });

    const finalClaim = await channel.channels.claimDelivery(workerId);
    expect(finalClaim?.delivery.messageId).toBe(thirdId);
    await channel.channels.startDeliveryAttempt(finalClaim!.delivery.id, finalClaim!.claimToken);
    await channel.channels.finishDelivery({
      claimToken: finalClaim!.claimToken,
      deliveryId: finalClaim!.delivery.id,
      outcome: "sent",
    });
    expect(await channel.channels.claimDelivery(workerId)).toBeNull();
  });

  it("joins retained answers for completed delegations while keeping runReply for failed delegations", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const parent = await storeFixture.startRunFixture("delegation-parent");

    const spawn = async (suffix: string) => {
      const task = await store.delegateThread({
        accessMode: parent.thread.accessMode,
        createdBy: parent.userId,
        environmentId: parent.environmentId,
        harnessInstanceId: parent.harnessInstance.id,
        idempotencyKey: `multi-answer-${suffix}`,
        modelSelection: testModelSelection,
        origin: { kind: "run", parentRunId: parent.run.id, parentThreadId: parent.thread.id },
        task: [{ type: "text", text: `Task ${suffix}` }],
        title: `Task ${suffix}`,
      });
      await store.claimCommand(task.command.id, `disp-${suffix}`);
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: parent.harnessInstance.id,
        leaseTokenHash: `lease-${suffix}`,
        runnerBootId: parent.runnerBootId,
        runnerId: parent.runnerId,
        runId: task.run.id,
        threadId: task.thread.id,
      });
      const emit = (ordinal: number, type: string, data: Record<string, unknown>) =>
        store.commitRunnerEvent({
          environmentId: parent.environmentId,
          runnerBootId: parent.runnerBootId,
          runnerId: parent.runnerId,
          event: pendingEvent({
            bindingGeneration: binding.bindingGeneration,
            environmentId: parent.environmentId,
            runId: task.run.id,
            threadId: task.thread.id,
            ordinal,
            type: type as never,
            data: data as never,
          }),
        });
      return { task, emit };
    };

    const ok = await spawn("ok");
    await ok.emit(0, "run.started", { status: "running" });
    await ok.emit(1, "assistant.message", {
      messageId: createId("message"),
      content: [{ type: "text", text: longReport }],
      phase: "final_answer",
    });
    await ok.emit(2, "assistant.message", {
      messageId: createId("message"),
      content: [{ type: "text", text: "Double checked the links." }],
    });
    await ok.emit(3, "run.completed", { status: "completed" });

    const okRow = await database
      .selectFrom("delegations")
      .select(["status", "resultText"])
      .where("id", "=", ok.task.assignment.id)
      .executeTakeFirstOrThrow();
    expect(okRow.status).toBe("completed");
    expect(okRow.resultText).toBe(`${longReport}\n\nDouble checked the links.`);

    const failed = await spawn("failed");
    await failed.emit(0, "run.started", { status: "running" });
    await failed.emit(1, "assistant.message", {
      messageId: createId("message"),
      content: [{ type: "text", text: longReport }],
      phase: "final_answer",
    });
    await failed.emit(2, "assistant.message", {
      messageId: createId("message"),
      content: [{ type: "text", text: "Hit an upstream error." }],
    });
    await failed.emit(3, "run.failed", {
      status: "failed",
      code: "harness_error",
      message: "API 500",
      retryable: false,
    });

    const failRow = await database
      .selectFrom("delegations")
      .select(["status", "resultText"])
      .where("id", "=", failed.task.assignment.id)
      .executeTakeFirstOrThrow();
    expect(failRow.status).toBe("failed");
    expect(failRow.resultText).toContain("Last reply before the error:\nHit an upstream error.");
    expect(failRow.resultText).not.toContain("Across recent X threads");

    // When combined answers exceed 64 KB, budget is reserved so the closing answer is never cut off.
    const huge = await spawn("huge");
    const hugeReport = `HEAD_MARKER ${"x".repeat(70_000)}`;
    const closingNote = "TAIL_MARKER_PRESERVED: deploy succeeded cleanly.";
    await huge.emit(0, "run.started", { status: "running" });
    await huge.emit(1, "assistant.message", {
      messageId: createId("message"),
      content: [{ type: "text", text: hugeReport }],
      phase: "final_answer",
    });
    await huge.emit(2, "assistant.message", {
      messageId: createId("message"),
      content: [{ type: "text", text: closingNote }],
    });
    await huge.emit(3, "run.completed", { status: "completed" });
    const hugeRow = await database
      .selectFrom("delegations")
      .select(["status", "resultText"])
      .where("id", "=", huge.task.assignment.id)
      .executeTakeFirstOrThrow();
    expect(hugeRow.status).toBe("completed");
    expect(hugeRow.resultText).toContain("HEAD_MARKER");
    expect(hugeRow.resultText).toContain(closingNote);
    expect(Buffer.byteLength(hugeRow.resultText ?? "", "utf8")).toBeLessThanOrEqual(65_536);
  });

  it("previews substantive answers in push notifications only when safe, keeping terminal messageId and visit checks", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const notifications = new NotificationStore(database);

    const runScenario = async (
      suffix: string,
      steps: (
        emit: (ordinal: number, type: string, data: Record<string, unknown>) => Promise<unknown>,
      ) => Promise<{
        readonly firstId: MessageId;
        readonly terminalId: MessageId;
      }>,
      visitMidRun = false,
    ) => {
      const f = await storeFixture.startRunFixture(suffix);
      const emit = (ordinal: number, type: string, data: Record<string, unknown>) =>
        store.commitRunnerEvent({
          environmentId: f.environmentId,
          runnerBootId: f.runnerBootId,
          runnerId: f.runnerId,
          event: pendingEvent({
            bindingGeneration: f.bindingGeneration,
            environmentId: f.environmentId,
            runId: f.run.id,
            threadId: f.thread.id,
            ordinal,
            type: type as never,
            data: data as never,
          }),
        });
      const { firstId, terminalId } = await steps(emit);
      if (visitMidRun) {
        // Place lastVisitedAt between firstId and terminalId: must NOT suppress notification.
        const first = await database
          .selectFrom("messages")
          .select("createdAt")
          .where("id", "=", firstId)
          .executeTakeFirstOrThrow();
        const midTime = new Date(first.createdAt.getTime() + 500);
        await database
          .updateTable("messages")
          .set({ createdAt: new Date(midTime.getTime() + 5_000) })
          .where("id", "=", terminalId)
          .execute();
        await database
          .insertInto("threadVisits")
          .values({
            threadId: f.thread.id,
            userId: f.userId,
            lastVisitedAt: midTime,
            updatedAt: midTime,
          })
          .onConflict((oc) =>
            oc
              .columns(["threadId", "userId"])
              .doUpdateSet({ lastVisitedAt: midTime, updatedAt: midTime }),
          )
          .execute();
      }
      const decided = await notifications.decide({
        type: "runFinished",
        runId: f.run.id,
        threadId: f.thread.id,
        attemptId: null,
        bindingGeneration: f.bindingGeneration,
        outcome: "completed",
      });
      return { decided, firstId, terminalId };
    };

    // 1. Safe: housekeeping tab_close + thin sign-off, with mid-run visit between first and terminal.
    const safe = await runScenario(
      "notif-safe",
      async (emit) => {
        const firstId = createId("message");
        const terminalId = createId("message");
        await emit(1, "assistant.message", {
          messageId: firstId,
          content: [{ type: "text", text: longReport }],
        });
        await emit(2, "tool.started", {
          callId: "close-1",
          arguments: {},
          tool: { namespace: "opensteer", name: "tab_close" },
        });
        await emit(3, "tool.completed", {
          callId: "close-1",
          isError: false,
          output: { text: "closed" },
        });
        await emit(4, "assistant.message", {
          messageId: terminalId,
          content: [{ type: "text", text: "Closed the tab." }],
        });
        await emit(5, "run.completed", { status: "completed" });
        return { firstId, terminalId };
      },
      true,
    );
    expect(safe.decided).toHaveLength(1);
    expect(safe.decided[0]!.view.messageId).toBe(safe.terminalId);
    expect(safe.decided[0]!.view.body).toContain("Across recent X threads");

    // 2. Unsafe: real work ran before a failure note -> notification MUST show the failure note.
    const postWork = await runScenario("notif-post-work", async (emit) => {
      const firstId = createId("message");
      const terminalId = createId("message");
      await emit(1, "assistant.message", {
        messageId: firstId,
        content: [{ type: "text", text: longReport }],
        phase: "final_answer",
      });
      await emit(2, "tool.started", {
        callId: "shell-1",
        arguments: { command: "deploy.sh" },
        tool: { namespace: "codex", name: "shell" },
      });
      await emit(3, "tool.completed", {
        callId: "shell-1",
        isError: true,
        output: { text: "failed" },
      });
      await emit(4, "assistant.message", {
        messageId: terminalId,
        content: [{ type: "text", text: "The deploy failed, so nothing was published." }],
      });
      await emit(5, "run.completed", { status: "completed" });
      return { firstId, terminalId };
    });
    expect(postWork.decided).toHaveLength(1);
    expect(postWork.decided[0]!.view.messageId).toBe(postWork.terminalId);
    expect(postWork.decided[0]!.view.body).toBe("The deploy failed, so nothing was published.");

    // 3. Unsafe: closing question -> notification MUST show the question.
    const question = await runScenario("notif-question", async (emit) => {
      const firstId = createId("message");
      const terminalId = createId("message");
      await emit(1, "assistant.message", {
        messageId: firstId,
        content: [{ type: "text", text: longReport }],
        phase: "final_answer",
      });
      await emit(2, "assistant.message", {
        messageId: terminalId,
        content: [{ type: "text", text: "Should I deploy now?" }],
      });
      await emit(3, "run.completed", { status: "completed" });
      return { firstId, terminalId };
    });
    expect(question.decided).toHaveLength(1);
    expect(question.decided[0]!.view.body).toBe("Should I deploy now?");
  });
});
