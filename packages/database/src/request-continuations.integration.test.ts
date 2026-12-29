import { commitPersonalMutation } from "./personal-mutation.js";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import { sql } from "kysely";
import { createId, type Request, type RequestCancellationReason } from "@opensteer/core";
import type { PendingAgentEventV2 } from "@opensteer/protocol";
import { OpensteerStore } from "./store.js";
import { cancelPending } from "./request-cancellation.js";
import { recoverLostRunTransaction } from "./run-recovery.js";
import { jsonValue, threadPathLinks } from "./store-primitives.js";
import "./connection.js";
import {
  describeStore,
  pendingEvent,
  type StoreFixture,
  testContinuationIdentity,
} from "./store.integration.test-support.js";
type Started = Awaited<ReturnType<StoreFixture["startRunFixture"]>>;
function open(store: OpensteerStore, fixture: Started, callId: string) {
  return store.requests.create({
    callId,
    kind: "browser.access",
    mode: "durable",
    originatingRunId: fixture.run.id,
    originatingThreadId: fixture.thread.id,
    requestedBy: fixture.userId,
    requiredActor: "requester",
    payload: {
      kind: "browser.access",
      reason: "Read email",
      suggestion: {
        kind: "user_choice",
      },
    },
    presentation: {
      kind: "external",
      title: "Choose a profile",
      subject: {
        kind: "task",
        id: fixture.thread.id,
      },
    },
  });
}
async function finish(store: OpensteerStore, fixture: Started, interrupted = false) {
  const row = await store.database
    .selectFrom("runs")
    .select("nextRunnerOrdinal")
    .where("id", "=", fixture.run.id)
    .executeTakeFirstOrThrow();
  await store.commitRunnerEvent({
    environmentId: fixture.environmentId,
    runnerId: fixture.runnerId,
    runnerBootId: fixture.runnerBootId,
    event: pendingEvent({
      bindingGeneration: fixture.bindingGeneration,
      environmentId: fixture.environmentId,
      runId: fixture.run.id,
      threadId: fixture.thread.id,
      ordinal: row.nextRunnerOrdinal,
      ...(interrupted
        ? ({
            type: "run.interrupted",
            data: {
              status: "interrupted",
            },
          } as const)
        : ({
            type: "run.completed",
            data: {
              status: "completed",
            },
          } as const)),
    }),
  });
}
describeStore("Request continuation admission", (it) => {
  for (const settled of ["closed", "answered"] as const) {
    it(`${settled === "closed" ? "starts nothing for a question closed by itself" : "goes on with the person's answer"} after a stop from a linked chat`, async ({
      storeFixture: { store, database, startRunFixture },
    }) => {
      const fixture = await startRunFixture(`chat-stop-question-${settled}`);
      const { request } = await store.requests.create({
        callId: "choose-export",
        kind: "person.question",
        mode: "durable",
        originatingRunId: fixture.run.id,
        originatingThreadId: fixture.thread.id,
        requestedBy: fixture.userId,
        requiredActor: "requester",
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title: "Choose export",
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
      expect(
        await store.stopTask(
          {
            type: "thread.stop",
            threadId: fixture.thread.id,
            idempotencyKey: "stop-from-chat",
            requestedBy: fixture.userId,
            subject: { kind: "person" },
            authoritySource: {
              kind: "user-session",
              userId: fixture.userId,
              chat: { occurredAt: new Date().toISOString() },
            },
          },
          new Set([fixture.thread.id]),
        ),
      ).not.toBeNull();
      await finish(store, fixture, true);
      if (settled === "answered")
        await store.requests.answerPersonQuestion({
          requestId: request.id,
          resolvedBy: fixture.userId,
          response: { kind: "form", answers: { format: ["CSV"] } },
          expectedRevision: (await store.requests.revision(request.id))!,
        });
      else
        await commitPersonalMutation(database, (tx) =>
          cancelPending(tx, {
            reason: "resource-deleted",
            requestIds: [request.id],
            resolvedAt: new Date(),
          }),
        );
      // As the continuation outbox sends it.
      await store.enqueueThreadInput({
        content: [{ type: "text", text: `Request ${request.id} settled.` }],
        idempotencyKey: `request-continuation:${request.id}`,
        policy: "queue",
        requestedBy: fixture.userId,
        source: {
          cause: "request-resolved",
          kind: "platform",
          referenceId: request.id,
          sourceRunId: fixture.run.id,
        },
        threadId: fixture.thread.id,
      });
      expect(
        await database
          .selectFrom("runs")
          .select("id")
          .where("threadId", "=", fixture.thread.id)
          .execute(),
      ).toHaveLength(settled === "answered" ? 2 : 1);
      if (settled === "closed")
        expect(
          await database
            .selectFrom("threadInputs")
            .select(["policy", "state"])
            .where("idempotencyKey", "=", `request-continuation:${request.id}`)
            .execute(),
        ).toEqual([{ policy: "report", state: "pending" }]);
    });
  }
  it("settles a durable question after reopening the store and refuses a stale revision", async ({
    storeFixture: { store, database, startRunFixture },
  }) => {
    const fixture = await startRunFixture("durable-question-reopen");
    const { request } = await store.requests.create({
      callId: "choose-export",
      kind: "person.question",
      mode: "durable",
      originatingRunId: fixture.run.id,
      originatingThreadId: fixture.thread.id,
      requestedBy: fixture.userId,
      requiredActor: "requester",
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Choose export",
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
    await open(store, fixture, "another-request");
    await finish(store, fixture, true);
    const reopened = new OpensteerStore(database);
    const page = await reopened.requests.waitingOnUserPage({ userId: fixture.userId, limit: 10 });
    expect(page.requests.map((entry) => entry.request.id)).toContain(request.id);
    const expectedRevision = page.reviewedRevisions[request.id]!;
    expect(expectedRevision).toBe(await reopened.requests.revision(request.id));
    expect(expectedRevision).not.toBe(page.pendingRequestsRevision);
    expect(BigInt(expectedRevision)).toBeGreaterThan(0n);
    const answer = {
      requestId: request.id,
      resolvedBy: fixture.userId,
      response: { kind: "form" as const, answers: { format: ["CSV"] } },
    };
    await expect(
      reopened.requests.answerPersonQuestion({ ...answer, expectedRevision: "0" }),
    ).rejects.toMatchObject({ code: "conflict", reason: "request-changed" });
    expect(await reopened.requests.get(request.id)).toMatchObject({
      status: "pending",
      response: null,
    });
    expect(
      (await reopened.requests.answerPersonQuestion({ ...answer, expectedRevision })).request,
    ).toMatchObject({ status: "fulfilled", response: answer.response });
  });
  for (const [narration, heldStop] of [
    [null, false],
    ["Let me check your calendar", false],
    ["I asked you to connect Gmail.", false],
    [null, true],
  ] as const) {
    it(`sends the channel an input-needed notice alongside ${heldStop ? "a hold stop" : (narration ?? "no reply")}`, async ({
      storeFixture,
    }) => {
      const { store, database, createChannelDeliveryFixture, enqueueHumanTrigger } = storeFixture;
      const channel = await createChannelDeliveryFixture("durable-request-notice");
      const base = channel.fixture;
      const turn = await enqueueHumanTrigger({
        content: [
          {
            type: "text",
            text: "Check email",
          },
        ],
        idempotencyKey: "channel-parked-seed",
        requestedBy: base.userId,
        threadId: base.thread.id,
      });
      await store.claimCommand(turn.command.id, "channel-parked-dispatcher");
      const runnerBootId = "channel-parked-boot";
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: base.harnessInstance.id,
        leaseTokenHash: "channel-parked-lease",
        runnerBootId,
        runnerId: base.runnerId,
        runId: turn.run.id,
        threadId: base.thread.id,
      });
      const fixture = {
        ...base,
        run: turn.run,
        runId: turn.run.id,
        turn,
        runnerBootId,
        bindingGeneration: binding.bindingGeneration,
      };
      await store.commitRunnerEvent({
        environmentId: fixture.environmentId,
        runnerId: fixture.runnerId,
        runnerBootId,
        event: pendingEvent({
          bindingGeneration: fixture.bindingGeneration,
          environmentId: fixture.environmentId,
          runId: fixture.run.id,
          threadId: fixture.thread.id,
          ordinal: 0,
          type: "run.started",
          data: {
            status: "running",
          },
        }),
      });
      await database
        .updateTable("runs")
        .set({
          replyTarget: sql`${JSON.stringify({
            kind: "channel",
            conversationId: channel.conversationId,
          })}::jsonb`,
        })
        .where("id", "=", fixture.run.id)
        .execute();
      await open(store, fixture, "needs-profile");
      await open(store, fixture, "needs-gmail");
      const earlyNotices = await database
        .selectFrom("bridgeDeliveries")
        .select("id")
        .where("conversationId", "=", channel.conversationId)
        .where("kind", "=", "status")
        .execute();
      expect(
        earlyNotices,
        "The channel must hear the Request while the Run is working",
      ).toHaveLength(1);
      if (narration)
        await store.commitRunnerEvent({
          environmentId: fixture.environmentId,
          runnerId: fixture.runnerId,
          runnerBootId,
          event: pendingEvent({
            bindingGeneration: fixture.bindingGeneration,
            environmentId: fixture.environmentId,
            runId: fixture.run.id,
            threadId: fixture.thread.id,
            ordinal: 1,
            type: "assistant.message",
            data: {
              content: [
                {
                  type: "text",
                  text: narration,
                },
              ],
              messageId: createId("message"),
            },
          }),
        });
      if (heldStop)
        await store.stopHeldRun((await store.runCapabilityScope(fixture.run.id))!, "limit");
      await finish(store, fixture, heldStop);
      const notices = await database
        .selectFrom("bridgeDeliveries")
        .select("content")
        .where("conversationId", "=", channel.conversationId)
        .where("kind", "=", "status")
        .execute();
      expect(notices).toHaveLength(1);
      expect(JSON.stringify(notices)).toContain("Waiting for an answer:");
      expect(JSON.stringify(notices)).toContain(fixture.thread.id);
    });
  }
  it("holds early answers until the Run ends and all durable siblings settle across Hosts", async ({
    storeFixture,
  }) => {
    const { store, database, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("request-continuation-batch");
    const secondHost = new OpensteerStore(database);
    const first = await open(store, fixture, "first");
    const second = await open(store, fixture, "second");
    const decline = async (host: OpensteerStore, requestId: typeof first.request.id) =>
      host.requests.resolveBrowserRequest({
        requestId,
        expectedRevision: (await host.requests.revision(requestId))!,
        resolvedBy: fixture.userId,
        response: {
          kind: "external",
          value: {
            decision: "declined",
          },
        },
      });
    await decline(secondHost, first.request.id);
    const visible = await store.requests.visiblePage({
      originatingThreadId: fixture.thread.id,
      limit: 50,
    });
    expect(visible.requests.find(({ id }) => id === first.request.id)?.status).toBe("declined");
    expect(visible.requests.find(({ id }) => id === second.request.id)?.status).toBe("pending");
    expect(await store.requests.listPendingContinuations()).toEqual([]);
    await finish(store, fixture);
    expect(await secondHost.requests.listPendingContinuations()).toEqual([]);
    const resolutions = await Promise.allSettled([
      decline(store, second.request.id),
      decline(secondHost, second.request.id),
    ]);
    expect(resolutions.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(resolutions.find((result) => result.status === "rejected")).toMatchObject({
      reason: {
        code: "conflict",
      },
    });
    const eligible = await Promise.all([
      store.requests.listPendingContinuations(),
      secondHost.requests.listPendingContinuations(),
    ]);
    const ids = [first.request.id, second.request.id].sort();
    for (const rows of eligible) expect(rows.map(({ request }) => request.id).sort()).toEqual(ids);
    const idempotencyKey = `request-continuation:${createHash("sha256").update(JSON.stringify(ids)).digest("hex")}`;
    const input = {
      content: [
        {
          type: "text" as const,
          text: "Both Requests were declined.",
        },
      ],
      idempotencyKey,
      policy: "queue" as const,
      requestedBy: fixture.userId,
      source: {
        kind: "platform" as const,
        cause: "request-resolved" as const,
        referenceId: first.request.id,
        sourceRunId: fixture.run.id,
      },
      threadId: fixture.thread.id,
    };
    const admitted = await Promise.all([
      store.enqueueThreadInput(input),
      secondHost.enqueueThreadInput(input),
    ]);
    expect(admitted[0].input.messageId).toBe(admitted[1].input.messageId);
    expect(
      await database
        .selectFrom("threadInputs")
        .select("messageId")
        .where("idempotencyKey", "=", idempotencyKey)
        .execute(),
    ).toHaveLength(1);
  });
  for (const ends of ["before-enqueue", "after-enqueue", "after-delivery"] as const) {
    it(`joins background after all siblings settle, preserving one continuation when it ends ${ends}`, async ({
      storeFixture,
    }) => {
      const { store, database, startRunFixture } = storeFixture;
      const fixture = await startRunFixture(`background-requests-${ends}`);
      const first = await open(store, fixture, "first");
      const second = await open(store, fixture, "second");
      const answer = async (requestId: typeof first.request.id) =>
        store.requests.resolveBrowserRequest({
          requestId,
          expectedRevision: (await store.requests.revision(requestId))!,
          resolvedBy: fixture.userId,
          response: {
            kind: "external",
            value: {
              decision: "declined",
            },
          },
        });
      await answer(first.request.id);
      await store.commitRunnerEvent({
        environmentId: fixture.environmentId,
        runnerId: fixture.runnerId,
        runnerBootId: fixture.runnerBootId,
        event: pendingEvent({
          bindingGeneration: fixture.bindingGeneration,
          environmentId: fixture.environmentId,
          runId: fixture.run.id,
          threadId: fixture.thread.id,
          ordinal: 1,
          type: "run.phase",
          data: {
            phase: "background",
          },
        }),
      });
      expect(await store.requests.listPendingContinuations()).toEqual([]);
      await answer(second.request.id);
      expect(
        (await store.requests.listPendingContinuations()).map(({ request }) => request.id).sort(),
      ).toEqual([first.request.id, second.request.id].sort());
      if (ends === "before-enqueue") await finish(store, fixture);
      const input = {
        content: [
          {
            type: "text" as const,
            text: "Both profiles were declined.",
          },
        ],
        idempotencyKey: `background-answers-${ends}`,
        policy: "queue" as const,
        requestedBy: fixture.userId,
        source: {
          kind: "platform" as const,
          cause: "request-resolved" as const,
          referenceId: first.request.id,
          sourceRunId: fixture.run.id,
        },
        threadId: fixture.thread.id,
      };
      const admitted = await store.enqueueThreadInput(input);
      expect(admitted.disposition).toBe(ends === "before-enqueue" ? "run-queued" : "steering");
      if (ends !== "before-enqueue") {
        expect(admitted.input.runId).toBe(fixture.run.id);
        if (ends === "after-delivery") {
          await store.claimCommand(admitted.command!.id, "background-continuation");
          await store.succeedCommand(admitted.command!.id);
        }
        await finish(store, fixture);
      }
      const replay = await store.enqueueThreadInput(input);
      expect(replay.input.messageId).toBe(admitted.input.messageId);
      const rows = await database
        .selectFrom("threadInputs")
        .selectAll()
        .where("idempotencyKey", "=", input.idempotencyKey)
        .execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.state).toBe(ends === "after-delivery" ? "delivered" : "pending");
    });
  }
  it("does not release answered Requests while the origin Run can still open another", async ({
    storeFixture,
  }) => {
    const { store, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("request-continuation-before-end");
    const request = await open(store, fixture, "first");
    await store.requests.resolveBrowserRequest({
      requestId: request.request.id,
      expectedRevision: (await store.requests.revision(request.request.id))!,
      resolvedBy: fixture.userId,
      response: {
        kind: "external",
        value: {
          decision: "declined",
        },
      },
    });
    expect(await store.requests.listPendingContinuations()).toEqual([]);
    await finish(store, fixture);
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toEqual([request.request.id]);
  });
  it("delivers a held answer once and retains fallback for an abandoned call", async ({
    storeFixture,
  }) => {
    const { store, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("held-request-delivery");
    const claims = (await store.runCapabilityScope(fixture.run.id))!;
    const held = await open(store, fixture, "held");
    const abandoned = await open(store, fixture, "abandoned");
    for (const requestId of [held.request.id, abandoned.request.id])
      await store.requests.resolveBrowserRequest({
        requestId,
        expectedRevision: (await store.requests.revision(requestId))!,
        resolvedBy: fixture.userId,
        response: {
          kind: "external",
          value: {
            decision: "declined",
          },
        },
      });
    const revision = (await store.requests.revision(held.request.id))!;
    const claim = (expected: string, signal?: AbortSignal) =>
      store.requests.markToolDelivered(held.request.id, claims, { revision: expected, signal });
    expect(await claim((BigInt(revision) + 1n).toString())).toBe("refused");
    await expect(claim(revision, AbortSignal.abort(new Error("read cancelled")))).rejects.toThrow(
      "read cancelled",
    );
    expect(await claim(revision)).toBe("delivered");
    expect(await store.requests.markToolDelivered(held.request.id, claims)).toBe(
      "already-delivered",
    );
    await finish(store, fixture);
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toEqual([abandoned.request.id]);
  });
  it("tells an answer again whose call the engine lost on a broken line, and asks nobody twice", async ({
    storeFixture,
  }) => {
    const { store, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("lost-answer");
    const claims = (await store.runCapabilityScope(fixture.run.id))!;
    let ordinal = 1;
    const reports = (...events: { type: PendingAgentEventV2["type"]; data: object }[]) =>
      store.commitRunnerEvents(
        events.map((event) => ({
          environmentId: fixture.environmentId,
          runnerId: fixture.runnerId,
          runnerBootId: fixture.runnerBootId,
          event: pendingEvent({
            bindingGeneration: fixture.bindingGeneration,
            environmentId: fixture.environmentId,
            runId: fixture.run.id,
            threadId: fixture.thread.id,
            ordinal: ordinal++,
            ...event,
          } as never),
        })),
      );
    const create = (title: string, callId: string) =>
      store.requests.create({
        askedByAgent: true,
        callId,
        kind: "person.question",
        mode: "durable",
        originatingRunId: fixture.run.id,
        originatingThreadId: fixture.thread.id,
        requestedBy: fixture.userId,
        requiredActor: "requester",
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title,
          fields: [{ id: "it", prompt: title, custom: true, multiSelect: false, secret: false }],
        },
      });
    const said = () =>
      ({
        type: "assistant.message",
        data: { content: [{ type: "text", text: "I asked." }], messageId: createId("message") },
      }) as const;
    /** One call of the engine: it asks, the person answers, and the answer leaves the Home. */
    const ask = async (title: string, callId: string, reportedLater = false) => {
      const call = { callId, tool: { namespace: "opensteer", name: "ask_person" } };
      const started = { type: "tool.started", data: { ...call, arguments: { title } } } as const;
      if (!reportedLater) await reports(started);
      const { request, replayed } = await create(title, callId);
      if (request.status === "pending")
        await store.requests.answerPersonQuestion({
          requestId: request.id,
          resolvedBy: fixture.userId,
          expectedRevision: (await store.requests.revision(request.id))!,
          response: { kind: "form", answers: { it: ["blue"] } },
        });
      expect(await store.requests.markToolDelivered(request.id, claims)).toBe("delivered");
      const returns = (isError: boolean) =>
        reports(...(reportedLater ? [started, said()] : []), {
          type: "tool.completed",
          data: {
            ...call,
            isError,
            output: {
              text: isError ? "The response was lost" : JSON.stringify({ id: request.id }),
            },
          },
        });
      return { id: request.id, replayed, returns };
    };

    const heard = await ask("Which size?", "heard");
    await heard.returns(false);
    const lost = await ask("Which colour?", "lost");
    await lost.returns(true);
    const again = await ask("Which colour?", "again");
    expect(again).toMatchObject({ id: lost.id, replayed: true });
    await again.returns(false);
    // Its computer could report nothing either until the line was back.
    const gone = await ask("Which shape?", "gone", true);
    await gone.returns(true);
    const other = await ask("Which size?", "other");
    expect(other.id).not.toBe(heard.id);
    await other.returns(false);

    // Whoever may ask nothing more hears nothing more either.
    expect(await store.stopHeldRun(claims, "limit")).not.toBeNull();
    await expect(create("Which shape?", "after the stop")).rejects.toMatchObject({
      code: "forbidden",
    });
    await finish(store, fixture, true);
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toEqual([gone.id]);
  });
  it("tells an answer again that was lost when the agent came back to read it", async ({
    storeFixture: { store, startRunFixture },
  }) => {
    const fixture = await startRunFixture("lost-read");
    const claims = (await store.runCapabilityScope(fixture.run.id))!;
    let ordinal = 1;
    const reports = (...events: { type: PendingAgentEventV2["type"]; data: object }[]) =>
      store.commitRunnerEvents(
        events.map((event) => ({
          environmentId: fixture.environmentId,
          runnerId: fixture.runnerId,
          runnerBootId: fixture.runnerBootId,
          event: pendingEvent({
            bindingGeneration: fixture.bindingGeneration,
            environmentId: fixture.environmentId,
            runId: fixture.run.id,
            threadId: fixture.thread.id,
            ordinal: ordinal++,
            ...event,
          } as never),
        })),
      );
    const create = (title: string, callId: string) =>
      store.requests.create({
        askedByAgent: true,
        callId,
        kind: "person.question",
        mode: "durable",
        originatingRunId: fixture.run.id,
        originatingThreadId: fixture.thread.id,
        requestedBy: fixture.userId,
        requiredActor: "requester",
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title,
          fields: [{ id: "it", prompt: title, custom: true, multiSelect: false, secret: false }],
        },
      });
    const call = (callId: string, name: string, given: object, output: object, isError = false) => [
      {
        type: "tool.started" as const,
        data: { callId, tool: { namespace: "opensteer", name }, arguments: given },
      },
      {
        type: "tool.completed" as const,
        data: {
          callId,
          tool: { namespace: "opensteer", name },
          isError,
          output: { text: isError ? "The response was lost" : JSON.stringify(output, null, 2) },
        },
      },
    ];
    /** The call that asked came back while the person had not answered yet. They do then. */
    const askAndGoOn = async (title: string) => {
      const { request } = await create(title, title);
      const asked = call(
        title,
        "ask_person",
        { title },
        { requestId: request.id, status: "pending" },
      );
      const answer = async () =>
        store.requests.answerPersonQuestion({
          requestId: request.id,
          resolvedBy: fixture.userId,
          expectedRevision: (await store.requests.revision(request.id))!,
          response: { kind: "form", answers: { it: ["blue"] } },
        });
      return { id: request.id, asked, answer };
    };
    const read = async (id: string, callId: string, isError: boolean) => {
      expect(await store.requests.markToolDelivered(id as never, claims)).not.toBe("refused");
      return call(
        callId,
        "opensteer_request_read",
        { requestId: id, waitMs: 1_000 },
        { request: { id, status: "fulfilled", question: { outcome: "answered" } } },
        isError,
      );
    };

    const lost = await askAndGoOn("Which colour?");
    await reports(...lost.asked);
    await lost.answer();
    await reports(...(await read(lost.id, "lost read", true)));
    // Nobody asks the person twice in the same words, either.
    expect(await create("Which colour?", "again")).toMatchObject({
      replayed: true,
      request: { id: lost.id },
    });
    // The computer could report none of it until the line was back.
    const gone = await askAndGoOn("Which shape?");
    await gone.answer();
    await reports(...gone.asked, ...(await read(gone.id, "gone read", true)));
    // Read twice, and one of them came through.
    const heard = await askAndGoOn("Which size?");
    await reports(...heard.asked);
    await heard.answer();
    await reports(...(await read(heard.id, "heard read", false)));
    await reports(...(await read(heard.id, "read once more", true)));

    await finish(store, fixture, true);
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id).toSorted(),
    ).toEqual([lost.id, gone.id].toSorted());
  });
  it("gives back an answer to the agent's own question alone, and asks anew for all that needs approval", async ({
    storeFixture,
  }) => {
    // A new kind of Request does not compile here until somebody decides what it is.
    const kinds = {
      "person.question": "given back",
      "harness.approval": "asked anew",
      "harness.input": "asked anew",
      "browser.access": "asked anew",
      "browser.password-sign-in": "asked anew",
      "browser.sign-in": "asked anew",
      "integration.access": "asked anew",
      "machine.full-disk-access": "asked anew",
      "device.access": "asked anew",
      "computer.app.access": "asked anew",
      "plugin.account": "asked anew",
      "plugin.approval": "asked anew",
      "plugin.input": "asked anew",
    } satisfies Record<Request["kind"], "given back" | "asked anew">;
    // These share the kind of a question.
    const others = {
      "a script to review": { scriptReview: "digest" },
      "a script reviewed": { callId: "script:browser_use:1" },
      "a command": { command: jsonValue({ type: "computer.restart" }) },
      "a device's needs": { settlement: jsonValue({ subjectKind: "device-needs" }) },
      "an operation": { agentOperation: jsonValue({ operationId: "op" }) },
      "another card": { presentation: jsonValue({ kind: "external", title: "another card" }) },
    };
    const cases: [string, Record<string, unknown>, "given back" | "asked anew"][] = [
      ...Object.entries(kinds).map(([kind, then]) => [kind, { kind }, then] as never),
      ...Object.entries(others).map(([name, patch]) => [name, patch, "asked anew"] as never),
      ["asked by another tool", {}, "asked anew"],
      ["never asked by a known call", {}, "asked anew"],
    ];
    const { store, database, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("kinds-of-requests");
    let ordinal = 1;
    const report = (type: PendingAgentEventV2["type"], data: object) =>
      store.commitRunnerEvent({
        environmentId: fixture.environmentId,
        runnerId: fixture.runnerId,
        runnerBootId: fixture.runnerBootId,
        event: pendingEvent({
          bindingGeneration: fixture.bindingGeneration,
          environmentId: fixture.environmentId,
          runId: fixture.run.id,
          threadId: fixture.thread.id,
          ordinal: ordinal++,
          type,
          data,
        } as never),
      });
    const create = async (title: string, callId: string) =>
      (
        await store.requests.create({
          askedByAgent: true,
          callId,
          kind: "person.question",
          mode: "durable",
          originatingRunId: fixture.run.id,
          originatingThreadId: fixture.thread.id,
          requestedBy: fixture.userId,
          requiredActor: "requester",
          payload: { kind: "person.question" },
          presentation: {
            kind: "form",
            title,
            fields: [{ id: "it", prompt: title, custom: true, multiSelect: false, secret: false }],
          },
        })
      ).request.id;
    const continuation = (requestId: string) =>
      database
        .selectFrom("requestContinuations")
        .select("status")
        .where("requestId", "=", requestId as never)
        .executeTakeFirstOrThrow();
    const first = new Map<string, string>();
    for (const [title, patch, then] of cases) {
      const requestId = await create(title, `first ${title}`);
      first.set(title, requestId);
      await store.requests.answerPersonQuestion({
        requestId,
        resolvedBy: fixture.userId,
        expectedRevision: (await store.requests.revision(requestId))!,
        response: { kind: "form", answers: { it: ["yes"] } },
      });
      await database
        .updateTable("requestContinuations")
        .set({ status: "delivered" })
        .where("requestId", "=", requestId)
        .execute();
      if (Object.keys(patch).length > 0)
        await database.updateTable("requests").set(patch).where("id", "=", requestId).execute();
      if (title !== "never asked by a known call") {
        const name = title === "asked by another tool" ? "access_request" : "ask_person";
        const call = { callId: `first ${title}`, tool: { namespace: "opensteer", name } };
        await report("tool.started", { ...call, arguments: { title } });
        await report("tool.completed", { ...call, isError: true, output: { text: "lost" } });
      }
      // Its call failed: only a question is to be told again.
      expect(await continuation(requestId), title).toEqual({
        status: then === "given back" ? "waiting" : "delivered",
      });
      await database
        .updateTable("requestContinuations")
        .set({ status: "waiting" })
        .where("requestId", "=", requestId)
        .execute();
      const second = await create(title, `second ${title}`);
      expect(second === requestId ? "given back" : "asked anew", title).toBe(then);
    }

    // The note after a loss tells the agent's own question alone, and only that is delivered with it.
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
        runId: fixture.run.id,
      }),
    );
    const { id: commandId } = await database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", fixture.run.id)
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    await store.claimCommand(commandId, "after the loss");
    const note = JSON.stringify((await store.loadRunDispatchContext(commandId)).inputs);
    for (const [title, , then] of cases)
      expect(note.includes(`'${title}' was`), title).toBe(then === "given back");
    await database
      .updateTable("threadInputs")
      .set({ state: "delivered" })
      .where("runId", "=", fixture.run.id)
      .where("state", "=", "claimed")
      .execute();
    await store.requests.listPendingContinuations().catch(() => undefined);
    for (const [title, , then] of cases)
      expect(await continuation(first.get(title)!), title).toEqual({
        status: then === "given back" ? "delivered" : "waiting",
      });
  });
  it("refuses stale delivery and stop without consuming fallback", async ({ storeFixture }) => {
    const { store, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("stale-held-request");
    const claims = (await store.runCapabilityScope(fixture.run.id))!;
    const opened = await open(store, fixture, "held");
    await store.requests.resolveBrowserRequest({
      requestId: opened.request.id,
      expectedRevision: (await store.requests.revision(opened.request.id))!,
      resolvedBy: fixture.userId,
      response: {
        kind: "external",
        value: {
          decision: "declined",
        },
      },
    });
    const stale = {
      ...claims,
      bindingGeneration: claims.bindingGeneration + 1,
    };
    expect(await store.requests.markToolDelivered(opened.request.id, stale)).toBe("refused");
    expect(await store.stopHeldRun(stale, "limit")).toBeNull();
    await finish(store, fixture);
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toEqual([opened.request.id]);
  });
  it("refuses an answered outcome after grant revocation while its Run is still running", async ({
    storeFixture,
  }) => {
    const { store, database, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("revoked-held-answer");
    const claims = (await store.runCapabilityScope(fixture.run.id))!;
    const opened = await open(store, fixture, "held");
    await store.requests.resolveBrowserRequest({
      requestId: opened.request.id,
      expectedRevision: (await store.requests.revision(opened.request.id))!,
      resolvedBy: fixture.userId,
      response: {
        kind: "external",
        value: {
          decision: "declined",
        },
      },
    });
    expect(await store.stopHeldRun(claims, "limit")).not.toBeNull();
    expect(
      await database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", fixture.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      status: "running",
    });
    expect(await store.requests.markToolDelivered(opened.request.id, claims)).toBe("refused");
    expect(
      await database
        .selectFrom("requestContinuations")
        .select("status")
        .where("requestId", "=", opened.request.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      status: "waiting",
    });
    await finish(store, fixture, true);
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toEqual([opened.request.id]);
  });
  for (const reason of ["limit", "queued-input", "device-access"] as const) {
    it(`stops a held Run for ${reason} without pausing or closing its Request`, async ({
      storeFixture,
    }) => {
      const { store, database, startRunFixture } = storeFixture;
      const fixture = await startRunFixture(`held-stop-${reason}`);
      const claims = (await store.runCapabilityScope(fixture.run.id))!;
      const opened = await open(store, fixture, "held");
      expect(await store.stopHeldRun(claims, reason)).toMatchObject({
        commandId: expect.any(String),
      });
      expect(await store.requests.markToolDelivered(opened.request.id, claims)).toBe("refused");
      expect((await store.requests.get(opened.request.id))?.status).toBe("pending");
      expect(
        await database
          .selectFrom("threads")
          .select("inputQueuePaused")
          .where("id", "=", fixture.thread.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        inputQueuePaused: false,
      });
      await finish(store, fixture);
      await store.requests.resolveBrowserRequest({
        requestId: opened.request.id,
        expectedRevision: (await store.requests.revision(opened.request.id))!,
        resolvedBy: fixture.userId,
        response: {
          kind: "external",
          value: {
            decision: "declined",
          },
        },
      });
      expect(
        (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
      ).toEqual([opened.request.id]);
    });
  }
  it("sees delivered person steers in every current hold, without replaying them into a later call", async ({
    storeFixture,
  }) => {
    const { store, database, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("held-person-steer");
    const opened = await open(store, fixture, "held");
    const steersAtAdmission = await store.requests.personSteerCount(fixture.run.id);
    const steered = await store.enqueueThreadInput({
      content: [
        {
          type: "text",
          text: "Use another route",
        },
      ],
      idempotencyKey: "person-steer",
      policy: "steer",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: fixture.thread.id,
    });
    const command = await database
      .selectFrom("commands")
      .selectAll()
      .where("id", "=", steered.command!.id)
      .executeTakeFirstOrThrow();
    expect(command.type).toBe("run.steer");
    await store.claimCommand(command.id, "person-steer-dispatch");
    expect(
      await store.requests.holdSnapshot(opened.request.id, fixture.run.id, steersAtAdmission),
      "A steer still on its way must keep the call held",
    ).toMatchObject({
      steered: false,
      queued: false,
    });
    await store.commitRunnerEvent({
      environmentId: fixture.environmentId,
      runnerId: fixture.runnerId,
      runnerBootId: fixture.runnerBootId,
      event: pendingEvent({
        bindingGeneration: fixture.bindingGeneration,
        environmentId: fixture.environmentId,
        runId: fixture.run.id,
        threadId: fixture.thread.id,
        ordinal: 1,
        type: "message.injected",
        data: {
          messageId: steered.input.messageId,
        },
      }),
    });
    expect(
      await database
        .selectFrom("threadInputs")
        .select("state")
        .where("messageId", "=", steered.input.messageId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      state: "delivered",
    });
    for (const snapshot of await Promise.all([
      store.requests.holdSnapshot(opened.request.id, fixture.run.id, steersAtAdmission),
      store.requests.holdSnapshot(opened.request.id, fixture.run.id, steersAtAdmission),
    ]))
      expect(snapshot).toMatchObject({
        steered: true,
        queued: false,
      });
    expect(
      await store.requests.holdSnapshot(
        opened.request.id,
        fixture.run.id,
        await store.requests.personSteerCount(fixture.run.id),
      ),
    ).toMatchObject({
      steered: false,
      queued: false,
    });
  });
  it("lets any work that waits release a held Request, but not a report", async ({
    storeFixture,
  }) => {
    const { store, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("held-machine-inputs");
    const opened = await open(store, fixture, "held");
    const steersAtAdmission = await store.requests.personSteerCount(fixture.run.id);
    // A standing task asked the person at night: the next wake must not wait for the morning's answer.
    for (const [policy, queued] of [
      ["report", false],
      ["queue", true],
    ] as const) {
      await store.enqueueThreadInput({
        content: [{ type: "text", text: "Machine work" }],
        idempotencyKey: `machine-${policy}`,
        policy,
        requestedBy: fixture.userId,
        source: { kind: "agent", runId: fixture.run.id },
        threadId: fixture.thread.id,
      });
      expect(
        await store.requests.holdSnapshot(opened.request.id, fixture.run.id, steersAtAdmission),
      ).toMatchObject({ queued, steered: false });
    }
  });
  it("releases an old Run's settled outcomes when a person starts newer work without holding their message", async ({
    storeFixture,
  }) => {
    const { store, startRunFixture } = storeFixture;
    const fixture = await startRunFixture("request-continuation-newer");
    const first = await open(store, fixture, "answered");
    await open(store, fixture, "still-pending");
    await store.requests.resolveBrowserRequest({
      requestId: first.request.id,
      expectedRevision: (await store.requests.revision(first.request.id))!,
      resolvedBy: fixture.userId,
      response: {
        kind: "external",
        value: {
          decision: "declined",
        },
      },
    });
    await finish(store, fixture);
    expect(await store.requests.listPendingContinuations()).toEqual([]);
    const next = await store.enqueueThreadInput({
      content: [
        {
          type: "text",
          text: "Skip that, continue with something else",
        },
      ],
      idempotencyKey: "continue-after-request",
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: fixture.thread.id,
    });
    expect(next.disposition).toBe("run-queued");
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toEqual([first.request.id]);
  });
  for (const reason of [
    "resource-deleted",
    "authority-revoked",
    "run-ended",
    "process-lost",
    "source-closed",
    "thread-archived",
  ] satisfies RequestCancellationReason[]) {
    it(`continues cancellation only when work remains (${reason})`, async ({ storeFixture }) => {
      const { store, database, startRunFixture } = storeFixture;
      const fixture = await startRunFixture(`request-cancel-${reason}`);
      const request = await open(store, fixture, "cancelled");
      await finish(store, fixture);
      await commitPersonalMutation(database, (tx) =>
        cancelPending(tx, {
          requestIds: [request.request.id],
          reason,
          resolvedAt: new Date(),
        }),
      );
      const eligible = await store.requests.listPendingContinuations();
      expect(eligible.map(({ request }) => request.id)).toEqual(
        reason === "resource-deleted" || reason === "authority-revoked" ? [request.request.id] : [],
      );
    });
  }
});
