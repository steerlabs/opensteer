import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createId, type RunId } from "@opensteer/core";
import type { PendingAgentEvent } from "@opensteer/protocol";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import { createStoreFixture, pendingEvent } from "./store.integration.test-support.js";

type Fixture = Awaited<ReturnType<typeof createStoreFixture>>;
type Run = Awaited<ReturnType<Fixture["startRunFixture"]>>;

type Report = Pick<PendingAgentEvent, "emittedAt" | "type"> & { readonly data: unknown };

/** What Claude Code reports in one step: it thought, says how full it is, and used a tool. */
function step(callId: string, startedAt: number): readonly Report[] {
  const tool = { namespace: "native", name: "bash" };
  const at = (seconds: number) => new Date(startedAt + seconds * 1_000).toISOString();
  return [
    {
      type: "reasoning.completed",
      data: { blockId: `think-${callId}`, text: "I should look first." },
      emittedAt: at(0),
    },
    {
      type: "tool.started",
      data: { callId, tool, arguments: {}, provisional: true },
      emittedAt: at(1),
    },
    {
      type: "tool.started",
      data: { callId, tool, arguments: { command: "ls" } },
      emittedAt: at(2),
    },
    {
      type: "run.context-measured",
      data: {
        usedTokens: 12_000,
        requestStartedAt: startedAt,
        measuredAt: startedAt + 2_000,
        promptCacheTtlMs: null,
      },
      emittedAt: at(2),
    },
    {
      type: "tool.completed",
      data: { callId, isError: false, output: { text: "notes.md" } },
      emittedAt: at(7),
    },
    {
      type: "assistant.message",
      data: {
        content: [{ type: "text", text: "There is one file." }],
        messageId: createId("message"),
      },
      emittedAt: at(9),
    },
    {
      type: "run.usage",
      data: { inputTokens: 12_000, outputTokens: 80 },
      emittedAt: at(9),
    },
  ];
}

/** What reaches the database. Row-lock instrumentation adds queries of its own, so it is off. */
async function statements(
  action: () => Promise<unknown>,
  answered?: (text: string, answer: pg.QueryResult) => void,
) {
  const sent: string[] = [];
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  const trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const first = args[0] as string | { readonly text?: string };
    const text = typeof first === "string" ? first : (first.text ?? "");
    sent.push(text);
    const answer = Reflect.apply(query, this, args);
    if (answered && answer instanceof Promise)
      void answer.then(
        (result: pg.QueryResult) => answered(text, result),
        () => undefined,
      );
    return answer as never;
  });
  try {
    await withLockOrderMode("off", action);
  } finally {
    trace.mockRestore();
  }
  return sent;
}

describe("reports of a Run that waited together", () => {
  let fixture: Fixture;
  beforeAll(async () => {
    fixture = await createStoreFixture();
  });
  afterAll(() => fixture.close());

  const inputs = async (run: Run, reports: readonly Report[]) => {
    const { nextRunnerOrdinal } = await fixture.database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", run.run.id)
      .executeTakeFirstOrThrow();
    return reports.map((report, index) => ({
      environmentId: run.environmentId,
      runnerBootId: run.runnerBootId,
      runnerId: run.runnerId,
      event: {
        ...pendingEvent({
          bindingGeneration: run.bindingGeneration,
          environmentId: run.environmentId,
          runId: run.run.id,
          threadId: run.threadId,
          ordinal: Number(nextRunnerOrdinal) + index,
          ...report,
        } as never),
        emittedAt: report.emittedAt,
      } as PendingAgentEvent,
    }));
  };

  /** Everything the reports left behind, without what differs between two Runs. */
  const recorded = async (runId: RunId) => {
    const db = fixture.database;
    const run = await db
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
      .select([
        "runs.nextRunnerOrdinal",
        "runs.status",
        "threads.lastReplyPreview",
        "threads.nextMessageSequence",
        "providerSessions.contextSnapshot",
      ])
      .where("runs.id", "=", runId)
      .executeTakeFirstOrThrow();
    const receipts = await db
      .selectFrom("runnerEventReceipts")
      .select(["ordinal", "disposition"])
      .where("runId", "=", runId)
      .orderBy("ordinal")
      .execute();
    const calls = await db
      .selectFrom("toolCalls")
      .select(["callId", "status", "isError", "arguments", "output", "provisional"])
      .where("runId", "=", runId)
      .execute();
    const items = await db
      .selectFrom("transcriptItems")
      .select(["kind", "visible", "isTurnStart"])
      .where("runId", "=", runId)
      .orderBy("position")
      .execute();
    const messages = await db
      .selectFrom("messages")
      .select(["content", "sequence", "kind"])
      .where("runId", "=", runId)
      .orderBy("sequence")
      .execute();
    return {
      ...run,
      contextSnapshot: { ...run.contextSnapshot, sourceRunId: null, sequence: null },
      receipts,
      calls,
      items,
      messages,
    };
  };

  it("are recorded in one commit, as they would be one by one", async () => {
    const alone = await fixture.startRunFixture("reports-alone");
    const together = await fixture.startRunFixture("reports-together");
    const startedAt = Date.now() - 60_000;
    const oneByOne = await inputs(alone, step("call", startedAt));
    const atOnce = await inputs(together, step("call", startedAt));

    const before = await statements(async () => {
      for (const input of oneByOne) await fixture.store.commitRunnerEvent(input);
    });
    const after = await statements(() => fixture.store.commitRunnerEvents(atOnce));

    expect(await recorded(together.run.id)).toEqual(await recorded(alone.run.id));
    expect(before.filter((text) => text === "commit")).toHaveLength(oneByOne.length);
    expect(after.filter((text) => text === "commit")).toHaveLength(1);
    expect(after.length, `${before.length} one by one`).toBeLessThanOrEqual(39);

    // They were written in the same instant, and still tell how long the tool ran.
    const call = await fixture.database
      .selectFrom("toolCalls")
      .select(["startedAt", "completedAt"])
      .where("runId", "=", together.run.id)
      .executeTakeFirstOrThrow();
    expect(call.completedAt!.getTime() - call.startedAt!.getTime()).toBe(6_000);
  });

  it("lock their task and read only what recording them uses of it", async () => {
    const run = await fixture.startRunFixture("reports-task-read");
    const at = new Date().toISOString();
    const say = (text: string): Report => ({
      type: "assistant.message",
      data: { content: [{ type: "text", text }], messageId: createId("message") },
      emittedAt: at,
    });
    const reports = await inputs(run, [
      ...step("read", Date.now() - 60_000),
      say("It is empty."),
      say("I am done."),
    ]);
    const read: string[][] = [];
    await statements(
      () => fixture.store.commitRunnerEvents(reports),
      (text, { fields }) => {
        if (/for no key update of "threads"/u.test(text)) read.push(fields.map(({ name }) => name));
      },
    );
    const columns = [
      "next_message_sequence",
      "id",
      "environment_id",
      "input_queue_paused",
      "status",
      "purpose",
      "origin_connection_id",
      "harness_instance_id",
      "access_mode",
      "model_selection",
      "chat",
      "assistant_name",
    ];
    // Once for them all, and again after a message, which took the task's next sequence.
    expect(read).toEqual([columns, columns, columns]);
    const { messages, nextMessageSequence } = await recorded(run.run.id);
    const next = Number(nextMessageSequence);
    expect(messages.slice(-3).map(({ sequence }) => Number(sequence))).toEqual([
      next - 3,
      next - 2,
      next - 1,
    ]);

    await fixture.database
      .updateTable("threads")
      .set({ removedAt: new Date() })
      .where("id", "=", run.threadId)
      .execute();
    const [late] = await inputs(run, step("removed", Date.now()));
    await expect(fixture.store.commitRunnerEvent(late!)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("are found already recorded when their answer was lost", async () => {
    const run = await fixture.startRunFixture("reports-again");
    const reports = await inputs(run, step("again", Date.now()));
    await fixture.store.commitRunnerEvents(reports);
    const before = await recorded(run.run.id);
    const again = await fixture.store.commitRunnerEvents(reports);
    expect(again.map(({ replayed }) => replayed)).toEqual(reports.map(() => true));
    expect(again.at(-1)?.throughOrdinal).toBe(reports.at(-1)?.event.ordinal);
    expect(await recorded(run.run.id)).toEqual(before);
  });

  it("record only what is new when a reconnect repeats the first of them", async () => {
    const run = await fixture.startRunFixture("reports-half-again");
    const whole = await fixture.startRunFixture("reports-whole");
    const startedAt = Date.now() - 60_000;
    const reports = await inputs(run, step("half", startedAt));
    for (const report of reports.slice(0, 2)) await fixture.store.commitRunnerEvent(report);
    const results = await fixture.store.commitRunnerEvents(reports);
    expect(results.map(({ replayed }) => replayed)).toEqual(reports.map((_, index) => index < 2));
    expect(results.at(-1)?.throughOrdinal).toBe(reports.at(-1)?.event.ordinal);

    await fixture.store.commitRunnerEvents(await inputs(whole, step("half", startedAt)));
    expect(await recorded(run.run.id)).toEqual(await recorded(whole.run.id));
  });

  it("are all left out when one of them is refused", async () => {
    const run = await fixture.startRunFixture("reports-refused");
    const before = await recorded(run.run.id);
    const reports = await inputs(run, [
      ...step("kept", Date.now()),
      // Its call has already finished.
      {
        type: "tool.started",
        data: { callId: "kept", tool: { namespace: "native", name: "bash" }, arguments: {} },
        emittedAt: new Date().toISOString(),
      },
    ]);
    await expect(fixture.store.commitRunnerEvents(reports)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await recorded(run.run.id)).toEqual(before);
    for (const report of reports.slice(0, -1)) await fixture.store.commitRunnerEvent(report);
    expect((await recorded(run.run.id)).receipts).toHaveLength(
      before.receipts.length + reports.length - 1,
    );
  });

  it("are taken alone when one does not follow the one before it", async () => {
    const run = await fixture.startRunFixture("reports-in-order");
    const [first, second] = await inputs(run, step("order", Date.now()));
    if (!first || !second) throw new Error("A step has reports");
    await fixture.store.commitRunnerEvent(first);
    const before = await recorded(run.run.id);
    const thought = { type: "reasoning.completed", data: { blockId: "other", text: "Else." } };
    const changed = {
      ...second,
      event: { ...second.event, ...thought } as PendingAgentEvent,
    };
    // One ordinal twice, first the same and then another report; and an old one after a new one.
    for (const group of [
      [second, second],
      [second, changed],
      [second, first],
    ]) {
      await expect(fixture.store.commitRunnerEvents(group)).rejects.toThrow(
        "must follow the one before it",
      );
      expect(await recorded(run.run.id)).toEqual(before);
    }
  });

  it("cannot replace the last report of a Run that ended", async () => {
    const run = await fixture.startRunFixture("reports-after-the-end");
    const at = new Date().toISOString();
    const [end] = await inputs(run, [
      { type: "run.completed", data: { status: "completed" }, emittedAt: at },
    ]);
    await fixture.store.commitRunnerEvent(end!);
    const digest = () =>
      fixture.database
        .selectFrom("runs")
        .select(["nextRunnerOrdinal", "lastRunnerDigest"])
        .where("id", "=", run.run.id)
        .executeTakeFirstOrThrow();
    const before = await digest();
    const late = (text: string) => ({
      type: "reasoning.completed" as const,
      data: { blockId: text, text },
      emittedAt: at,
    });
    const [one] = await inputs(run, [late("One.")]);
    const [other] = await inputs(run, [late("Another.")]);
    await expect(fixture.store.commitRunnerEvents([one!, other!])).rejects.toThrow();
    expect(await digest()).toEqual(before);
  });

  it("are only reports: nothing that starts, ends or asks", async () => {
    const run = await fixture.startRunFixture("reports-only");
    await expect(
      fixture.store.commitRunnerEvents(
        await inputs(run, [
          {
            type: "run.completed",
            data: { status: "completed" },
            emittedAt: new Date().toISOString(),
          },
        ]),
      ),
    ).rejects.toThrow("Only a Run's reports can be recorded together");
  });
});
