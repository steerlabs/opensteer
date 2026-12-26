import pg from "pg";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import type { PendingAgentEvent } from "@opensteer/protocol";
import { createDatabase } from "./connection.js";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import { withDatabaseOperationSignal } from "./operation-budget.js";
import { personFirst } from "./person-first.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  createStoreFixture,
  pendingEvent,
  testContinuationIdentity,
  testModelSelection,
} from "./store.integration.test-support.js";
import { ownTestDatabaseProducer } from "./test-database.test-support.js";

type Fixture = Awaited<ReturnType<typeof createStoreFixture>>;
type Run = Awaited<ReturnType<Fixture["startRunFixture"]>>;
type Said = Pick<PendingAgentEvent, "type"> & { readonly data: unknown };

const tool = { namespace: "native", name: "bash" };
const at = "2026-12-24T09:00:00.000Z";
/** What an agent reports most: a finished thought and the tool it was about, or the tool's end. */
const starts = (callId: string): readonly Said[] => [
  { type: "reasoning.completed", data: { blockId: `think-${callId}`, text: "Look first." } },
  { type: "tool.started", data: { callId, tool, arguments: { command: "ls" } } },
];
const ends = (callId: string): readonly Said[] => [
  { type: "tool.completed", data: { callId, isError: false, output: { text: "notes.md" } } },
];

describe("reports of several Runs that wait for the row", () => {
  let fixture: Fixture;
  let holder: ReturnType<typeof createDatabase>;
  beforeAll(async () => {
    fixture = await createStoreFixture();
    ({ holder } = await ownTestDatabaseProducer(fixture.databaseUrl, async () => {
      const holder = createDatabase({ connectionString: fixture.databaseUrl, maxConnections: 3 });
      return { holder, close: () => holder.destroy() };
    }));
  });
  afterAll(() => fixture.close());

  const runs = async (name: string, count: number) => {
    const started: Run[] = [];
    for (let index = 0; index < count; index++)
      started.push(await fixture.startRunFixture(`${name}-${index}`));
    return started;
  };

  const inputs = async (run: Run, said: readonly Said[], after = 0) => {
    const { nextRunnerOrdinal } = await fixture.database
      .selectFrom("runs")
      .select("nextRunnerOrdinal")
      .where("id", "=", run.run.id)
      .executeTakeFirstOrThrow();
    return said.map((one, index) => ({
      environmentId: run.environmentId,
      runnerBootId: run.runnerBootId,
      runnerId: run.runnerId,
      event: {
        ...pendingEvent({
          bindingGeneration: run.bindingGeneration,
          environmentId: run.environmentId,
          runId: run.run.id,
          threadId: run.threadId,
          ordinal: Number(nextRunnerOrdinal) + after + index,
          ...one,
        } as never),
        emittedAt: at,
      } as PendingAgentEvent,
    }));
  };

  /** Waits until so many commits stand at a row of this table that another holds. */
  const standing = (table: "client_sync_state" | "runs", count: number) =>
    vi.waitFor(
      async () => {
        const { rows } = await sql<{ count: number }>`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and query like ${`%"${table}"%`}
      `.execute(fixture.database);
        expect(rows[0]?.count).toBe(count);
      },
      { timeout: 10_000, interval: 20 },
    );

  /** Everything `wait` asks for waits for the person's row, and gets it once all of it is asked. */
  const whileHeld = async <T>(
    wait: () => readonly Promise<T>[] | Promise<readonly Promise<T>[]>,
    atTheRow?: number,
  ) => {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = holder.transaction().execute(async (tx) => {
      await tx.selectFrom("clientSyncState").select("deploymentId").forNoKeyUpdate().execute();
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const waiting = await wait();
    // Two at most have opened their transactions and stand at the row.
    await standing("client_sync_state", atTheRow ?? Math.min(2, waiting.length));
    release.resolve();
    await holding;
    return Promise.allSettled(waiting);
  };

  /** Holds a Run's own row, so a commit that has the person's row stands there. */
  const holdRun = async (run: Run) => {
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = holder.transaction().execute(async (tx) => {
      await tx
        .selectFrom("runs")
        .select("id")
        .where("id", "=", run.run.id)
        .forNoKeyUpdate()
        .execute();
      held.resolve();
      await release.promise;
    });
    await held.promise;
    return async () => {
      release.resolve();
      await holding;
    };
  };

  const head = async () =>
    Number(
      (
        await fixture.database
          .selectFrom("clientSyncState")
          .select("sequence")
          .executeTakeFirstOrThrow()
      ).sequence,
    );

  /** What the reports of a Run left behind, without what differs between two Runs. */
  const recorded = async (run: Run) => {
    const db = fixture.database;
    return {
      run: await db
        .selectFrom("runs")
        .innerJoin("threads", "threads.id", "runs.threadId")
        .select(["runs.nextRunnerOrdinal", "runs.status", "threads.nextTranscriptPosition"])
        .where("runs.id", "=", run.run.id)
        .executeTakeFirstOrThrow(),
      receipts: await db
        .selectFrom("runnerEventReceipts")
        .select(["ordinal", "disposition"])
        .where("runId", "=", run.run.id)
        .orderBy("ordinal")
        .execute(),
      calls: await db
        .selectFrom("toolCalls")
        .select(["callId", "status", "isError", "arguments", "output"])
        .where("runId", "=", run.run.id)
        .execute(),
      items: await db
        .selectFrom("transcriptItems")
        .select(["kind", "position", "visible", "isTurnStart"])
        .where("runId", "=", run.run.id)
        .orderBy("position")
        .execute(),
      feed: await db
        .selectFrom("clientChanges")
        .select(["entityKind", "operation"])
        .where("scopeKey", "=", `thread:${run.threadId}`)
        .orderBy("sequence")
        .orderBy("ordinal")
        .execute(),
    };
  };
  /** The commits that took the Run's reports, by their place in the feed. */
  const commits = async (run: Run) =>
    (
      await fixture.database
        .selectFrom("runnerEventReceipts")
        .select("committedHead")
        .where("runId", "=", run.run.id)
        .orderBy("ordinal")
        .execute()
    ).map(({ committedHead }) => Number(committedHead));

  it("are written in one commit, each as if it had come alone", async () => {
    const alone = await fixture.startRunFixture("bundle-alone");
    await fixture.store.commitRunnerEvents(await inputs(alone, starts("call")));
    await fixture.store.commitRunnerEvents(await inputs(alone, ends("call")));

    const together = await runs("bundle", 4);
    for (const said of [starts("call"), ends("call")]) {
      const groups = await Promise.all(together.map((run) => inputs(run, said)));
      const before = await head();
      const results = await whileHeld(() =>
        groups.map((group) => fixture.store.commitRunnerEvents(group)),
      );
      expect(results).toEqual(
        groups.map((group) => ({
          status: "fulfilled",
          value: group.map(({ event }) =>
            expect.objectContaining({ throughOrdinal: event.ordinal, replayed: false }),
          ),
        })),
      );
      expect((await head()) - before).toBe(1);
    }
    const expected = await recorded(alone);
    for (const run of together) expect(await recorded(run)).toEqual(expected);
  });

  it("keep positions when a tool is repeated or a message takes a place between reports", async () => {
    const [alone, tools, mixed] = await runs("positions", 3);
    const says: Said = {
      type: "assistant.message",
      data: { content: [{ type: "text", text: "Done." }], messageId: createId("message") },
    };
    const events = [...starts("call"), ...ends("call"), ...ends("call")];
    await fixture.store.commitRunnerEvents(await inputs(alone!, events));
    const groups = [
      await inputs(tools!, events),
      await inputs(mixed!, [...starts("call"), says, ...ends("call")]),
    ];
    const before = await head();
    const results = await whileHeld(() =>
      groups.map((group) => fixture.store.commitRunnerEvents(group)),
    );
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    expect((await head()) - before).toBe(1);
    const one = await recorded(alone!);
    expect(await recorded(tools!)).toEqual(one);
    const other = await recorded(mixed!);
    expect(BigInt(other.run.nextTranscriptPosition)).toBe(
      BigInt(one.run.nextTranscriptPosition) + 1n,
    );
    expect(other.items.slice(-3).map((item) => item.kind)).toEqual([
      "reasoning",
      "tool",
      "message",
    ]);
  });

  it("cost the row far less than one after the other", async () => {
    const together = await runs("cheap", 9);
    const groups = await Promise.all(together.map((run) => inputs(run, starts("call").slice(1))));
    let sent = 0;
    let positionWrites = 0;
    const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    const trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      sent += 1;
      const statement = args[0] as string | { text?: string };
      const text = typeof statement === "string" ? statement : statement.text;
      if (/update "?threads"? set "?next_transcript_position"?/i.test(text ?? ""))
        positionWrites += 1;
      return Reflect.apply(query, this, args) as never;
    });
    const count = async (action: () => Promise<unknown>) => {
      const before = sent;
      await action();
      return sent - before;
    };
    try {
      await withLockOrderMode("off", async () => {
        const one = await count(() => fixture.store.commitRunnerEvents(groups[0]!));
        expect(positionWrites).toBe(1);
        positionWrites = 0;
        const eight = await count(() =>
          whileHeld(() => groups.slice(1).map((group) => fixture.store.commitRunnerEvents(group))),
        );
        expect(positionWrites).toBe(1);
        expect(eight, `${one} for one`).toBeLessThan((one * 8) / 2);
      });
    } finally {
      trace.mockRestore();
    }
  });

  it("are of every kind, a subagent's beside those of the task that started it", async () => {
    const [parent, other] = await runs("kinds", 2);
    const task = await fixture.store.delegateThread({
      accessMode: parent!.thread.accessMode,
      createdBy: parent!.userId,
      environmentId: parent!.environmentId,
      harnessInstanceId: parent!.harnessInstance.id,
      idempotencyKey: "kinds-child",
      modelSelection: testModelSelection,
      origin: {
        kind: "run",
        parentRunId: parent!.run.id,
        parentThreadId: parent!.threadId,
      },
      task: [{ type: "text", text: "Count the notes" }],
      title: "Count the notes",
    });
    await fixture.store.claimCommand(task.command.id, "kinds-dispatcher");
    const binding = await fixture.store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: parent!.harnessInstance.id,
      leaseTokenHash: "kinds-lease",
      runnerBootId: parent!.runnerBootId,
      runnerId: parent!.runnerId,
      runId: task.run.id,
      threadId: task.run.threadId,
    });
    const child: Run = {
      ...parent!,
      run: task.run as Run["run"],
      threadId: task.run.threadId,
      bindingGeneration: binding.bindingGeneration,
    };
    const [started] = await inputs(child, [{ type: "run.started", data: { status: "running" } }]);
    await fixture.store.commitRunnerEvent(started!);

    const says = (text: string): Said => ({
      type: "assistant.message",
      data: { content: [{ type: "text", text }], messageId: createId("message") },
    });
    const usage: Said = { type: "run.usage", data: { inputTokens: 12_000, outputTokens: 80 } };
    const measured: Said = {
      type: "run.context-measured",
      data: {
        usedTokens: 12_000,
        requestStartedAt: 900,
        measuredAt: 1_000,
        promptCacheTtlMs: null,
      },
    };
    const groups = [
      await inputs(other!, [...starts("a"), measured]),
      await inputs(child, [says("There are two notes."), usage]),
      await inputs(parent!, [says("I ask for a count."), measured]),
    ];
    const before = await head();
    const settled = await whileHeld(() =>
      groups.map((group) => fixture.store.commitRunnerEvents(group)),
    );
    expect(settled.map(({ status }) => status)).toEqual(groups.map(() => "fulfilled"));
    expect((await head()) - before).toBe(1);
    const said = await fixture.database
      .selectFrom("threads")
      .select(["id", "lastReplyPreview"])
      .where("id", "in", [parent!.threadId, child.threadId])
      .execute();
    expect(new Map(said.map((one) => [one.id, one.lastReplyPreview]))).toEqual(
      new Map([
        [parent!.threadId, "I ask for a count."],
        [child.threadId, "There are two notes."],
      ]),
    );
  });

  it("leave a failed tool a commit of its own", async () => {
    const together = await runs("failed-tool", 4);
    for (const run of together)
      await fixture.store.commitRunnerEvents(await inputs(run, starts("call")));
    // Two failed: one stands at the row first, the other waits among the rest.
    const groups = await Promise.all(
      together.map((run, index) =>
        inputs(run, [
          {
            type: "tool.completed",
            data: { callId: "call", isError: index % 2 === 0, output: { text: "It broke" } },
          },
        ]),
      ),
    );
    const settled = await whileHeld(() =>
      groups.map((group) => fixture.store.commitRunnerEvents(group)),
    );
    expect(settled.map(({ status }) => status)).toEqual(groups.map(() => "fulfilled"));
    const [first, second, third, fourth] = (await Promise.all(together.map(commits))).map((all) =>
      all.at(-1)!,
    );
    expect(second).toBe(fourth);
    expect(new Set([first, second, third]).size).toBe(3);
  });

  it("give the answers lost by several Runs back, each in its own commit", async () => {
    const together = await runs("lost", 3);
    const question = { namespace: "opensteer", name: "ask_person" };
    const { requests } = fixture.store;
    const asked = await Promise.all(
      together.slice(0, 2).map(async (run) => {
        const title = "Which colour?";
        await fixture.store.commitRunnerEvents(
          await inputs(run, [
            {
              type: "tool.started",
              data: { callId: "call", tool: question, arguments: { title } },
            },
          ]),
        );
        const { request } = await requests.create({
          askedByAgent: true,
          callId: "call",
          kind: "person.question",
          mode: "durable",
          originatingRunId: run.run.id,
          originatingThreadId: run.threadId,
          requestedBy: run.userId,
          requiredActor: "requester",
          payload: { kind: "person.question" },
          presentation: {
            kind: "form",
            title,
            fields: [{ id: "it", prompt: title, custom: true, multiSelect: false, secret: false }],
          },
        });
        await requests.answerPersonQuestion({
          requestId: request.id,
          resolvedBy: run.userId,
          expectedRevision: (await requests.revision(request.id))!,
          response: { kind: "form", answers: { it: ["blue"] } },
        });
        const claims = (await fixture.store.runCapabilityScope(run.run.id))!;
        expect(await requests.markToolDelivered(request.id, claims)).toBe("delivered");
        return request.id;
      }),
    );
    const groups = [
      await inputs(together[2]!, starts("call")),
      ...(await Promise.all(
        together.slice(0, 2).map((run) =>
          inputs(run, [
            {
              type: "tool.completed",
              data: { callId: "call", isError: true, output: { text: "The response was lost" } },
            },
          ]),
        ),
      )),
    ];
    const settled = await whileHeld(() =>
      groups.map((group) => fixture.store.commitRunnerEvents(group)),
    );
    expect(settled.map(({ status }) => status)).toEqual(groups.map(() => "fulfilled"));
    const answers = await fixture.database
      .selectFrom("requestContinuations")
      .select("status")
      .where("requestId", "in", asked)
      .execute();
    expect(answers).toEqual([{ status: "waiting" }, { status: "waiting" }]);
  });

  it("do not suffer from one that is refused", async () => {
    const [bad, late, ...good] = await runs("refused", 4);
    for (const said of [starts("call"), ends("call")])
      await fixture.store.commitRunnerEvents(await inputs(bad!, said));
    const before = { bad: await recorded(bad!), late: await recorded(late!) };
    const groups = await Promise.all(good.map((run) => inputs(run, starts("call"))));
    // One starts a tool that has already ended; the other speaks for a binding that is gone.
    const again = await inputs(bad!, starts("call"));
    const stale = (await inputs(late!, starts("call"))).map((input) => ({
      ...input,
      event: { ...input.event, bindingGeneration: input.event.bindingGeneration + 1 },
    }));
    const [refused, gone, ...kept] = await whileHeld(() =>
      [again, stale, ...groups].map((group) => fixture.store.commitRunnerEvents(group)),
    );
    expect(refused).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
    expect(gone).toMatchObject({ status: "rejected", reason: { code: "forbidden" } });
    expect(kept.map(({ status }) => status)).toEqual(good.map(() => "fulfilled"));
    expect(await recorded(bad!)).toEqual(before.bad);
    expect(await recorded(late!)).toEqual(before.late);
    for (const run of good) expect((await recorded(run)).calls).toHaveLength(1);
  });

  it("are found already recorded where only the answer was lost", async () => {
    const [again, ...others] = await runs("again", 4);
    const said = await inputs(again!, starts("call"));
    await fixture.store.commitRunnerEvents(said);
    const before = await recorded(again!);
    const groups = await Promise.all(others.map((run) => inputs(run, starts("call"))));
    const start = await head();
    const [repeated, ...fresh] = await whileHeld(() =>
      [said, ...groups].map((group) => fixture.store.commitRunnerEvents(group)),
    );
    expect(repeated).toMatchObject({
      status: "fulfilled",
      value: said.map(() => ({ replayed: true })),
    });
    expect(await recorded(again!)).toEqual(before);
    expect(fresh.map(({ status }) => status)).toEqual(others.map(() => "fulfilled"));
    // The repeated one changes nothing, and the others still share their commit.
    expect((await head()) - start).toBe(1);
  });

  it("are not given up with the one whose caller gives up", async () => {
    const [first, ...others] = await runs("given-up", 3);
    const groups = await Promise.all([first!, ...others].map((run) => inputs(run, starts("call"))));
    // Their commit gets the person's row, and then stands at the last Run's.
    const release = await holdRun(others.at(-1)!);
    const caller = new AbortController();
    const answers: Promise<unknown>[] = [];
    await whileHeld(async () => {
      answers.push(
        withDatabaseOperationSignal(caller.signal, Date.now() + 60_000, () =>
          fixture.store.commitRunnerEvents(groups[0]!),
        ),
      );
      // It stands at the row before the others come, so it is the one that takes them along.
      await standing("client_sync_state", 1);
      answers.push(...groups.slice(1).map((group) => fixture.store.commitRunnerEvents(group)));
      return [];
    }, 2);
    await standing("runs", 1);
    const settled = Promise.allSettled(answers);
    caller.abort(new Error("The caller left"));
    await release();
    const [gone, ...kept] = await settled;
    expect(gone).toMatchObject({ status: "rejected" });
    expect(kept.map(({ status }) => status)).toEqual(others.map(() => "fulfilled"));
  });

  it("are not given up with a caller whose own are already written", async () => {
    const [first, second, third] = await runs("written", 3);
    const [one, two, three] = await Promise.all(
      [first!, second!, third!].map((run) => inputs(run, starts("call"))),
    );
    const releaseFirst = await holdRun(first!);
    const releaseThird = await holdRun(third!);
    const caller = new AbortController();
    const answers: Promise<unknown>[] = [];
    await whileHeld(async () => {
      answers.push(fixture.store.commitRunnerEvents(one!));
      await standing("client_sync_state", 1);
      // The second at the row: the first takes its reports along.
      answers.push(
        withDatabaseOperationSignal(caller.signal, Date.now() + 60_000, () =>
          fixture.store.commitRunnerEvents(two!),
        ),
      );
      return [];
    }, 2);
    await standing("runs", 1);
    // Another Run reports while those two are written. The second then has the row for nothing.
    const other = fixture.store.commitRunnerEvents(three!);
    await releaseFirst();
    await Promise.all(answers);
    await standing("runs", 1);
    caller.abort(new Error("The caller left"));
    await releaseThird();
    await expect(other).resolves.toHaveLength(2);
  });

  it("keep the order inside a Run, whatever else is waiting", async () => {
    const [first, second] = await runs("order", 2);
    const results = await whileHeld(() => []);
    expect(results).toEqual([]);
    const [one, two, three] = [
      await inputs(first!, starts("a")),
      await inputs(second!, starts("a")),
      await inputs(first!, ends("a"), 2),
    ];
    const settled = await whileHeld(() =>
      [one, two, three].map((group) => fixture.store.commitRunnerEvents(group)),
    );
    expect(settled.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect((await recorded(first!)).calls).toMatchObject([{ status: "completed" }]);
    const heads = await commits(first!);
    expect(heads).toEqual(heads.toSorted((left, right) => left - right));
  });

  it("never hold up what a person waits for", async () => {
    const reports = await runs("person", 6);
    const groups = await Promise.all(reports.map((run) => inputs(run, starts("call"))));
    let person = 0;
    const settled = await whileHeld(() => [
      ...groups.map((group) => fixture.store.commitRunnerEvents(group)),
      personFirst(true, () =>
        commitPersonalMutation(fixture.database, async (_tx, mutation) => {
          mutation.bumpResource("settings" as never);
          mutation.pendingRequestsChanged();
          person = Number(mutation.sequence);
          return [];
        }),
      ),
    ]);
    expect(settled.map(({ status }) => status)).toEqual(settled.map(() => "fulfilled"));
    const heads = (await Promise.all(reports.map(commits))).map((all) => all.at(-1)!);
    // Before it only the two that stood at the row already, each with nothing but its own Run.
    const before = heads.filter((one) => one < person);
    expect(before).toHaveLength(2);
    expect(new Set(before).size).toBe(2);
    expect(new Set(heads.filter((one) => one > person)).size).toBe(1);
  });

  it("count bytes when limiting a shared commit", async () => {
    const reports = await runs("bytes", 2);
    const groups = await Promise.all(
      reports.map((run) =>
        inputs(run, [
          { type: "reasoning.completed", data: { blockId: "thought", text: "語".repeat(24_000) } },
        ]),
      ),
    );
    const settled = await whileHeld(() =>
      groups.map((group) => fixture.store.commitRunnerEvents(group)),
    );
    expect(settled.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    const heads = (await Promise.all(reports.map(commits))).map((all) => all.at(-1)!);
    expect(new Set(heads).size).toBe(2);
  });

  it("share a commit only up to eight reports", async () => {
    const reports = await runs("many", 10);
    const groups = await Promise.all(
      reports.map((run) => inputs(run, [...starts("a"), ...ends("a")])),
    );
    const start = await head();
    await whileHeld(() => groups.map((group) => fixture.store.commitRunnerEvents(group)));
    const { rows } = await sql<{ reports: number }>`
      select count(*)::int as reports from runner_event_receipts
      where run_id = any(${reports.map(({ run }) => run.id)}::text[]) and committed_head > ${start}
      group by committed_head
    `.execute(fixture.database);
    expect(rows.reduce((sum, { reports }) => sum + reports, 0)).toBe(30);
    expect(Math.max(...rows.map(({ reports }) => reports))).toBeLessThanOrEqual(8);
    expect(rows.length).toBeLessThan(10);
  });
});
