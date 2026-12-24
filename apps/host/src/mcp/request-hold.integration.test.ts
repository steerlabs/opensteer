import { createId, type RequestId } from "@opensteer/core";
import { CommandRequestStore, readTranscriptPage } from "@opensteer/database";
import {
  describeStore,
  pendingEvent,
  liveRequest,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import { RealtimeHub } from "@opensteer/orchestration";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql } from "kysely";
import { expect, onTestFinished, vi } from "vitest";
import { ContinuationService } from "../agents/continuation-service.js";
import type { RunCaller } from "./agent-caller.js";
import { RequestHold } from "./request-hold.js";

async function setup(storeFixture: StoreFixture, suffix: string) {
  const { store, database } = storeFixture;
  const fixture = await storeFixture.startRunFixture(suffix);
  const claims = (await store.runCapabilityScope(fixture.run.id))!;
  const opened = await store.requests.create({
    callId: "held",
    kind: "browser.access",
    mode: "durable",
    originatingRunId: fixture.run.id,
    originatingThreadId: fixture.thread.id,
    requestedBy: fixture.userId,
    requiredActor: "requester",
    payload: { kind: "browser.access", reason: "Read mail", suggestion: { kind: "user_choice" } },
    presentation: {
      kind: "external",
      title: "Choose a profile",
      subject: { kind: "thread", id: fixture.thread.id },
    },
  });
  const continuations = new ContinuationService({
    requests: store.requests,
    commands: { enqueueThreadInput: (input) => store.enqueueThreadInput(input) },
    onError: (error) => {
      throw error;
    },
  });
  const controller = new AbortController();
  const stopped = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  let reads = 0;
  // As the Home does: a commit's scopes wake whoever waits on them, and nothing else does.
  const realtime = new RealtimeHub();
  storeFixture.observePersonalCommits((head, scopes) => realtime.wake(head, scopes));
  const hold = new RequestHold({
    store: {
      ...store,
      stopHeldRun: (scope, reason) => store.stopHeldRun(scope, reason),
      requests: {
        markToolDelivered: (id, scope) => store.requests.markToolDelivered(id, scope),
        personSteerCount: (id) => store.requests.personSteerCount(id),
        holdSnapshot: async (...args) => {
          const snapshot = await store.requests.holdSnapshot(...args);
          reads++;
          read.resolve();
          return snapshot;
        },
      },
    },
    continuations,
    realtime,
    onError: (error) => {
      throw error;
    },
    onStopped: () => {
      stopped.resolve();
      controller.abort(new Error("Run stopped"));
    },
  });
  const input = {
    caller: { claims } as RunCaller,
    result: { requestId: opened.request.id, status: "pending" },
    tool: "access_request",
    admittedAt: Date.now(),
    steersAtAdmission: 0,
    limitMs: 45_000,
    signal: controller.signal,
  };
  const answer = async (id: RequestId = opened.request.id) =>
    store.requests.resolveBrowserRequest({
      requestId: id,
      expectedRevision: (await store.requests.revision(id))!,
      resolvedBy: fixture.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
  const emit = async (
    type: "run.completed" | "run.interrupted" | "run.phase" | "message.injected",
    data: object,
  ) => {
    const run = await database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", fixture.run.id)
      .executeTakeFirstOrThrow();
    return store.commitRunnerEvent({
      environmentId: fixture.environmentId,
      runnerId: fixture.runnerId,
      runnerBootId: fixture.runnerBootId,
      event: pendingEvent({
        bindingGeneration: fixture.bindingGeneration,
        environmentId: fixture.environmentId,
        runId: fixture.run.id,
        threadId: fixture.thread.id,
        ordinal: run.nextRunnerOrdinal,
        type,
        data,
      } as Parameters<typeof pendingEvent>[0]),
    });
  };
  const drain = async () => {
    continuations.notify();
    await continuations.close();
  };
  /** How the Run ended, as its row and its transcript item say. */
  const ending = async () => {
    const row = await database
      .selectFrom("runs")
      .select(["status", "interruptedCause"])
      .where("id", "=", fixture.run.id)
      .executeTakeFirstOrThrow();
    const page = await readTranscriptPage(database, {
      viewerId: fixture.userId,
      scope: { kind: "thread", threadId: fixture.thread.id },
    });
    const item =
      page.kind === "page"
        ? page.items.find((entry) => entry.kind === "run" && entry.runId === fixture.run.id)
        : undefined;
    return { ...row, item };
  };
  const wakes = () =>
    database
      .selectFrom("threadInputs")
      .select("messageId")
      .where("authoritySource", "@>", {
        kind: "platform",
        cause: "request-resolved",
        sourceRunId: fixture.run.id,
      })
      .execute();
  return {
    ...fixture,
    store,
    database,
    claims,
    request: opened.request,
    controller,
    stopped,
    read,
    reads: () => reads,
    hold,
    input,
    answer,
    emit,
    ending,
    drain,
    wakes,
    continuations,
  };
}

function deadline<T>(promise: Promise<T>, message: string): Promise<T> {
  return withTimeout(promise, 3000, { timeoutError: () => new Error(message) });
}

describeStore("Held Request lifecycle", (it) => {
  for (const [outcome, message] of [
    [{ status: "done", result: { type: "plugins.connection.set" } }, "it was made"],
    [{ status: "failed", code: "conflict", message: "Changed" }, "Changed"],
    [{ status: "unknown" }, "does not know whether it took effect"],
  ] as const) {
    it(`waits for the command receipt and delivers the same answer on replay (${outcome.status})`, async ({
      storeFixture,
    }) => {
      const f = await setup(storeFixture, `held-command-${outcome.status}`);
      const commands = new CommandRequestStore(f.database, f.store.requests);
      const proposal = {
        ownerUserId: f.userId,
        origin: { runId: f.run.id, threadId: f.thread.id },
        callId: "held-command",
        part: {
          type: "plugins.connection.set",
          family: "plugins",
          face: "approve",
          summary: "Connect the plugin",
          gives: null,
          command: { type: "plugins.connection.set" },
          secretPaths: [],
          governs: { kind: "plugin", id: "plugin" },
          askKey: "a".repeat(64),
          argumentsDigest: "b".repeat(64),
          proposer: { kind: "run", name: "Agent", taskTitle: null, key: f.thread.id },
          agentReason: null,
          editor: null,
        },
        presentation: {
          kind: "external",
          title: "Connect the plugin",
          subject: { kind: "thread", id: f.thread.id },
        },
      } satisfies Parameters<CommandRequestStore["open"]>[0];
      const opened = await commands.open(proposal);
      if (opened.status !== "pending") throw new Error("Expected a pending command");
      const requestId = opened.request.id;
      await commands.beginApproval({
        requestId,
        expectedRevision: (await f.store.requests.revision(requestId))!,
        resolvedBy: f.userId,
        accept: () => undefined,
        approvalKey: "approve",
        approved: { command: proposal.part.command },
      });
      const retry = await commands.open(proposal);
      expect(retry).toMatchObject({ status: "answered", outcome: { status: "running" } });
      const approved = (await f.store.requests.get(requestId))!;
      expect(approved.status).toBe("fulfilled");
      await expect(f.continuations.outcome(approved)).resolves.toBeNull();

      const input = { ...f.input, tool: "opensteer_command" };
      const first = f.hold.wait({ ...input, result: { requestId, status: "pending" } });
      void first.catch(() => undefined);
      try {
        await deadline(f.read.promise, "Hold never read the approved command");
        await commands.settle(requestId, outcome);
        const result = await deadline(first, "Receipt never reached the held call");
        expect(result?.record).toMatchObject({ requestId, status: "answered", outcome });
        expect(result?.text).toContain(message);
        await expect(f.hold.wait({ ...input, result: retry })).resolves.toEqual(result);
        const settled = await commands.open(proposal);
        await expect(f.hold.wait({ ...input, result: settled })).resolves.toMatchObject({
          record: { requestId, status: "answered", outcome },
        });
      } finally {
        f.controller.abort();
        await Promise.allSettled([first]);
        await f.continuations.close();
      }
    });
  }

  for (const aborted of [false, true]) {
    it(`delivers ${aborted ? "one fallback after abort" : "the answer in the call with no wake-up"}`, async ({
      storeFixture,
    }) => {
      const f = await setup(storeFixture, `inline-${aborted}`);
      const call = f.hold.wait(f.input);
      void call.catch(() => undefined);
      try {
        await deadline(f.read.promise, "Hold never read its Request");
        if (aborted) {
          f.controller.abort(new Error("disconnected"));
          await expect(call).rejects.toThrow("disconnected");
        }
        await f.answer();
        if (!aborted)
          expect(await deadline(call, "Answer never reached the held call")).toMatchObject({
            record: { status: "declined" },
          });
        await f.emit("run.completed", { status: "completed" });
        await f.drain();
        expect(await f.wakes()).toHaveLength(aborted ? 1 : 0);
      } finally {
        f.controller.abort();
        await Promise.allSettled([call]);
        await f.continuations.close();
      }
    });
  }

  it("keeps holding while a parallel live Request makes the Run waiting", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture, "parallel-live-request");
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined);
    try {
      await deadline(f.read.promise, "Hold never read its Request");
      await f.store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerId: f.runnerId,
        runnerBootId: f.runnerBootId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          runId: f.run.id,
          threadId: f.thread.id,
          ordinal: 1,
          type: "request.opened",
          data: {
            request: liveRequest({
              id: createId("request"),
              harnessInstanceId: f.harnessInstance.id,
              requestedBy: f.userId,
              runId: f.run.id,
              threadId: f.thread.id,
              presentation: {
                kind: "choice",
                title: "Native question",
                options: [{ id: "allow", label: "Allow", hint: "confirm" }],
              },
            }),
          },
        }),
      });
      expect(
        await f.database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", f.run.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "waiting" });
      await f.answer();
      expect(
        await deadline(call, "Parallel live Request released or blocked the durable hold"),
      ).toMatchObject({ record: { status: "declined" } });
      expect(
        await f.database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", f.run.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "waiting" });
    } finally {
      f.controller.abort();
      await Promise.allSettled([call]);
      await f.continuations.close();
    }
  });

  // Each kind of commit that can change what a held call reads, made while it waits. Nothing but
  // that commit wakes the call, so a writer that told nobody would leave it waiting.
  type Held = Awaited<ReturnType<typeof setup>>;
  const say = (f: Held, policy: "queue" | "steer") =>
    f.store.enqueueThreadInput({
      content: [{ type: "text", text: "Do this instead" }],
      idempotencyKey: `person-${policy}`,
      policy,
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: f.thread.id,
    });
  const pending = { record: { status: "pending" } };
  const endings: readonly (readonly [string, (f: Held) => Promise<unknown>, object | string])[] = [
    ["an answer", (f) => f.answer(), { record: { status: "declined" } }],
    [
      "a withdrawal",
      (f) =>
        f.store.requests.withdraw({
          requestId: f.request.id,
          threadId: f.thread.id,
          withdrawnBy: f.userId,
        }),
      { record: { status: "withdrawn" } },
    ],
    ["a message that waits its turn", (f) => say(f, "queue"), "Run stopped"],
    [
      "a delivered steer",
      async (f) => {
        const { command, input } = await say(f, "steer");
        await f.store.claimCommand(command!.id, "held-steer-dispatch");
        await f.emit("message.injected", { messageId: input.messageId });
      },
      { record: { next: expect.stringContaining("A private steer released this call") } },
    ],
    ["a move to the background", (f) => f.emit("run.phase", { phase: "background" }), pending],
    [
      "the Run's completion",
      (f) => f.emit("run.completed", { status: "completed" }),
      "The Request's execution has ended",
    ],
    [
      "the Run's interruption",
      (f) => f.emit("run.interrupted", { status: "interrupted" }),
      "The Request's execution has ended",
    ],
  ];
  for (const [name, commit, ending] of endings)
    it(`wakes a waiting call for ${name}`, async ({ storeFixture }) => {
      const f = await setup(storeFixture, "wakes-held");
      const call = f.hold.wait(f.input);
      void call.catch(() => undefined);
      try {
        await deadline(f.read.promise, "Hold never read its Request");
        await commit(f);
        const ended = deadline(call, `Nothing told the held call about ${name}`);
        if (typeof ending === "string") await expect(ended).rejects.toThrow(ending);
        else expect(await ended).toMatchObject(ending);
      } finally {
        f.controller.abort();
        await Promise.allSettled([call]);
        await f.continuations.close();
      }
    });

  it("reads nothing for another task's commits", async ({ storeFixture }) => {
    const f = await setup(storeFixture, "held-quiet");
    const other = await storeFixture.startRunFixture("held-other-task");
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined);
    try {
      await deadline(f.read.promise, "Hold never read its Request");
      const before = f.reads();
      await f.store.enqueueThreadInput({
        content: [{ type: "text", text: "Elsewhere" }],
        idempotencyKey: "other-task",
        policy: "queue",
        requestedBy: other.userId,
        source: { kind: "human" },
        threadId: other.thread.id,
      });
      await f.hold.admit(f.input.caller);
      expect(f.reads()).toBe(before);
    } finally {
      f.controller.abort();
      await Promise.allSettled([call]);
      await f.continuations.close();
    }
  });

  it("serializes inline delivery against finalization", async ({ storeFixture }) => {
    const f = await setup(storeFixture, "mark-finalize");
    try {
      await f.answer();
      const [marked] = await deadline(
        Promise.all([
          f.store.requests.markToolDelivered(f.request.id, f.claims),
          f.emit("run.completed", { status: "completed" }),
        ]),
        "Mark and finalization did not finish",
      );
      await f.drain();
      expect(await f.wakes()).toHaveLength(marked === "refused" ? 1 : 0);
    } finally {
      await f.continuations.close();
    }
  });

  it("refuses marking after a background flip while the live drain renders", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture, "mark-background");
    const rendering = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const outcome = f.continuations.outcome.bind(f.continuations);
    vi.spyOn(f.continuations, "outcome").mockImplementation(async (request) => {
      rendering.resolve();
      await deadline(release.promise, "Drain render was never released");
      return outcome(request);
    });
    try {
      await f.answer();
      await f.emit("run.phase", { phase: "background" });
      f.continuations.notify();
      await deadline(rendering.promise, "Live continuation drain never rendered");
      expect(await f.store.requests.markToolDelivered(f.request.id, f.claims)).toBe("refused");
      release.resolve();
      await f.drain();
      expect(await f.wakes()).toHaveLength(1);
    } finally {
      release.resolve();
      await f.continuations.close();
    }
  });

  for (const kind of ["limit", "queued"] as const) {
    it(`stops for ${kind}, preserves the open Request and allows its later wake-up`, async ({
      storeFixture,
    }) => {
      const f = await setup(storeFixture, `stop-${kind}`);
      if (kind === "limit") f.input.admittedAt -= f.input.limitMs;
      else
        await f.store.enqueueThreadInput({
          content: [{ type: "text", text: "Do this next" }],
          idempotencyKey: "queued-person",
          policy: "queue",
          requestedBy: f.userId,
          source: { kind: "human" },
          threadId: f.thread.id,
        });
      const call = f.hold.wait(f.input);
      void call.catch(() => undefined);
      try {
        await deadline(f.stopped.promise, "Held Run never stopped");
        await expect(call).rejects.toThrow("Run stopped");
        expect((await f.store.requests.get(f.request.id))?.status).toBe("pending");
        expect(
          await f.database
            .selectFrom("threads")
            .select("inputQueuePaused")
            .where("id", "=", f.thread.id)
            .executeTakeFirstOrThrow(),
        ).toEqual({ inputQueuePaused: false });
        await f.emit("run.interrupted", { status: "interrupted" });
        // Nobody stopped it: it ended to wait on the answer, and says so to
        // newer apps only, since older ones refuse a cause they do not know.
        const ended = await f.ending();
        expect(ended).toMatchObject({ status: "interrupted", interruptedCause: "request-hold" });
        expect(ended.item).toMatchObject({ stopCause: "request-hold" });
        expect(ended.item).not.toHaveProperty("interruptedCause");
        await f.answer();
        await f.drain();
        expect(await f.wakes()).toHaveLength(1);
      } finally {
        f.controller.abort();
        await Promise.allSettled([call]);
        await f.continuations.close();
      }
    });
  }

  /**
   * A call that has waited a while, so that only the event itself, and not a read already on its
   * way, can end it. Its timers are the test's to move; the database answers for real.
   */
  async function parked(f: Awaited<ReturnType<typeof setup>>) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let settled = false;
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined).then(() => (settled = true));
    const quiet = async () => {
      for (let spent = 0; spent < 3_000; spent += 250) {
        await vi.advanceTimersByTimeAsync(250);
        for (let turn = 0; turn < 3; turn++) await sql`select 1`.execute(f.database);
      }
      expect(settled, "the call ended with nothing to end it").toBe(false);
    };
    await quiet();
    return {
      call,
      quiet,
      /** What ended it must reach it within 3 s. */
      async ends(message: string) {
        await vi.waitFor(() => expect(settled, message).toBe(true), { timeout: 3_000 });
        return call;
      },
    };
  }

  it("stops for a message the person queues while the call is parked", async ({ storeFixture }) => {
    const f = await setup(storeFixture, "parked-queued");
    const hold = await parked(f);
    try {
      await f.store.enqueueThreadInput({
        content: [{ type: "text", text: "Do this next" }],
        idempotencyKey: "queued-while-parked",
        policy: "queue",
        requestedBy: f.userId,
        source: { kind: "human" },
        threadId: f.thread.id,
      });
      await expect(hold.ends("The queued message never ended the hold")).rejects.toThrow(
        "Run stopped",
      );
      expect((await f.store.requests.get(f.request.id))?.status).toBe("pending");
    } finally {
      f.controller.abort();
      vi.useRealTimers();
      await Promise.allSettled([hold.call]);
      await f.continuations.close();
    }
  });

  it("releases a parked call once a steer reached the engine, not while it is on its way", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture, "parked-steer");
    const hold = await parked(f);
    try {
      const steered = await f.store.enqueueThreadInput({
        content: [{ type: "text", text: "Use another route" }],
        idempotencyKey: "steer-while-parked",
        policy: "steer",
        requestedBy: f.userId,
        source: { kind: "human" },
        threadId: f.thread.id,
      });
      await f.store.claimCommand(steered.command!.id, "steer-dispatch");
      await hold.quiet();
      await f.emit("message.injected", { messageId: steered.input.messageId });
      expect(await hold.ends("The steer never released the call")).toMatchObject({
        record: { status: "pending", next: expect.stringContaining("private steer") },
      });
      expect((await f.store.requests.get(f.request.id))?.status).toBe("pending");
    } finally {
      f.controller.abort();
      vi.useRealTimers();
      await Promise.allSettled([hold.call]);
      await f.continuations.close();
    }
  });

  it("hands a parked call back when its Run goes on in the background", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture, "parked-background");
    const hold = await parked(f);
    try {
      await f.emit("run.phase", { phase: "background" });
      expect(await hold.ends("The call stayed parked")).toMatchObject({
        record: { status: "pending", next: expect.any(String) },
      });
    } finally {
      f.controller.abort();
      vi.useRealTimers();
      await Promise.allSettled([hold.call]);
      await f.continuations.close();
    }
  });

  it("reads as stopped when the person also stopped a Run its hold ended", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture, "stop-person-after-hold");
    f.input.admittedAt -= f.input.limitMs;
    const call = f.hold.wait(f.input);
    void call.catch(() => undefined);
    try {
      await deadline(f.stopped.promise, "Held Run never stopped");
      await f.store.enqueueRunnerControl({
        idempotencyKey: "person-stop-after-hold",
        requestedBy: f.userId,
        runId: f.run.id,
        threadId: f.thread.id,
        type: "run.interrupt",
      });
      await f.emit("run.interrupted", { status: "interrupted" });
      const ended = await f.ending();
      expect(ended).toMatchObject({ status: "interrupted", interruptedCause: null });
      expect(ended.item).not.toHaveProperty("stopCause");
    } finally {
      f.controller.abort();
      await Promise.allSettled([call]);
      await f.continuations.close();
    }
  });
});
