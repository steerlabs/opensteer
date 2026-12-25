import pg from "pg";
import { sql } from "kysely";
import { describe, expect, vi } from "vitest";
import type { RunId } from "@opensteer/core";
import type { PendingAgentEvent } from "@opensteer/protocol";
import { createDatabase } from "./connection.js";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import { pauseAfterLock } from "./lock-race.test-support.js";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import { recordRunNotAdmitted } from "./connection-disconnect.js";
import { OpensteerStore } from "./store.js";
import {
  describeStore,
  pendingEvent,
  testContinuationIdentity,
  testModelSelection,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { jsonValue } from "./store-primitives.js";

const tool = { namespace: "native", name: "bash" };
const started = (callId: string) => ({
  type: "tool.started" as const,
  data: { callId, tool, arguments: { command: "ls" } },
});
const completed = (callId: string) => ({
  type: "tool.completed" as const,
  data: { callId, isError: false, output: { text: "notes.md" } },
});
const thought = (text: string) => ({
  type: "reasoning.completed" as const,
  data: { blockId: text, text },
});
type Report = Pick<PendingAgentEvent, "type"> & { readonly data: unknown };

type Started = Awaited<ReturnType<StoreFixture["startRunFixture"]>>;
type Bound = Pick<
  Started,
  "bindingGeneration" | "environmentId" | "runnerBootId" | "runnerId" | "threadId"
> & { readonly runId: RunId };

const bound = (run: Started): Bound => ({ ...run, runId: run.run.id });

/** The next reports of a Run, as its Runner sends them. */
async function reportsOf({ database }: StoreFixture, run: Bound, reports: readonly Report[]) {
  const { nextRunnerOrdinal } = await database
    .selectFrom("runs")
    .select("nextRunnerOrdinal")
    .where("id", "=", run.runId)
    .executeTakeFirstOrThrow();
  return reports.map((report, index) => ({
    environmentId: run.environmentId,
    runnerBootId: run.runnerBootId,
    runnerId: run.runnerId,
    event: pendingEvent({
      bindingGeneration: run.bindingGeneration,
      environmentId: run.environmentId,
      runId: run.runId,
      threadId: run.threadId,
      ordinal: Number(nextRunnerOrdinal) + index,
      ...report,
    } as never),
  }));
}

const callsOf = async ({ database }: StoreFixture, runId: RunId) =>
  (
    await database
      .selectFrom("toolCalls")
      .select(["callId", "status"])
      .where("runId", "=", runId)
      .orderBy("callId")
      .execute()
  ).map(({ callId, status }) => `${callId} ${status}`);

const dispositionsOf = async ({ database }: StoreFixture, runId: RunId) =>
  (
    await database
      .selectFrom("runnerEventReceipts")
      .select("disposition")
      .where("runId", "=", runId)
      .orderBy("ordinal")
      .execute()
  ).map(({ disposition }) => disposition);

/** How often an action read the attempts: with the Run it locked, and in a statement of its own. */
async function looks(action: () => Promise<unknown>) {
  const sent: string[] = [];
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  const trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const first = args[0] as string | { readonly text?: string };
    const text = typeof first === "string" ? first : (first.text ?? "");
    if (/from "run_attempts"/u.test(text)) sent.push(text);
    return Reflect.apply(query, this, args) as never;
  });
  try {
    // Row-lock instrumentation adds queries of its own, so it is off.
    await withLockOrderMode("off", action);
  } finally {
    trace.mockRestore();
  }
  return {
    withTheRun: sent.filter((text) => /for no key update of "runs"/u.test(text)).length,
    again: sent.filter((text) => !/for no key update of "runs"/u.test(text)).length,
  };
}

/** Whoever comes first writes over connections of this name, so what waits for it can be told. */
const first = "opensteer-first-of-two";
async function asFirst<Result>(
  { databaseUrl }: StoreFixture,
  act: (database: StoreFixture["database"]) => Promise<Result>,
) {
  const database = createDatabase({
    connectionString: databaseUrl,
    applicationName: first,
    maxConnections: 2,
  });
  try {
    return await act(database);
  } finally {
    await database.destroy();
  }
}

const theSyncRow = /from "client_sync_state" .*for no key update/u;
// PostgreSQL shows a waiting statement's first kilobyte.
const theRun = /^select "runs"\.\*, "receipt"\./u;
/** Until this lock, and no other, is waited for, and the first of the two is what holds it. */
const untilWaitingFor = (lock: RegExp, { database }: StoreFixture) =>
  expect
    .poll(
      async () =>
        (
          await sql<{ statement: string; holder: string }>`
            select waiting.query as statement, holder.application_name as holder
            from pg_stat_activity waiting
              cross join lateral unnest(pg_blocking_pids(waiting.pid)) as blocking(pid)
              join pg_stat_activity holder on holder.pid = blocking.pid
            where waiting.datname = current_database() and waiting.wait_event_type = 'Lock'
          `.execute(database)
        ).rows,
    )
    .toEqual([{ statement: expect.stringMatching(lock), holder: first }]);

/** What the report came to: "recorded", or how it was refused. */
const outcome = (report: Promise<unknown>) =>
  report.then(
    () => "recorded",
    ({ code, message }: { code?: string; message: string }) => `${code}: ${message}`,
  );

interface Race {
  readonly run: Bound;
  /** The change, made through a store on a connection of its own. */
  readonly change: (store: OpensteerStore) => Promise<unknown>;
  /** The write after which the change holds what it has done and has yet to commit it. */
  readonly made: (node: string) => boolean;
}

const writes = (kind: "Insert" | "Update", table: string) => (node: string) =>
  node.startsWith(`{"kind":"${kind}QueryNode"`) && node.includes(`"name":"${table}"`);
const readsTheRunWithItsAttempt = (node: string) => /attempt_?admitted_?grant/iu.test(node);

const report = (store: OpensteerStore, inputs: Awaited<ReturnType<typeof reportsOf>>) =>
  inputs.length === 1 ? store.commitRunnerEvent(inputs[0]!) : store.commitRunnerEvents(inputs);

/** The change is made and not yet committed when the report comes, and waits for it. */
const changeFirst = (fixture: StoreFixture, race: Race, reports: readonly Report[]) =>
  asFirst(fixture, async (database) => {
    const inputs = await reportsOf(fixture, race.run, reports);
    const barrier = pauseAfterLock(database, race.made);
    const change = race.change(new OpensteerStore(barrier.database));
    let reported: Promise<string> | undefined;
    try {
      await Promise.race([barrier.reached, change.then(() => expect.fail("Nothing was changed"))]);
      reported = outcome(report(fixture.store, inputs));
      await untilWaitingFor(theSyncRow, fixture);
      barrier.release();
      await change;
      return await reported;
    } finally {
      barrier.release();
      await Promise.allSettled([change, reported]);
      expect(barrier.conflicts).toEqual([]);
    }
  });

/** The report has read its Run with the attempt when the change comes, and waits for it. */
const reportFirst = (fixture: StoreFixture, race: Race, reports: readonly Report[]) =>
  asFirst(fixture, async (database) => {
    const inputs = await reportsOf(fixture, race.run, reports);
    const barrier = pauseAfterLock(database, readsTheRunWithItsAttempt);
    const reported = outcome(report(new OpensteerStore(barrier.database), inputs));
    let change: Promise<unknown> | undefined;
    try {
      await barrier.reached;
      change = race.change(fixture.store);
      void change.catch(() => undefined);
      await untilWaitingFor(theSyncRow, fixture);
      barrier.release();
      const result = await reported;
      await change;
      return result;
    } finally {
      barrier.release();
      await Promise.allSettled([change, reported]);
      expect(barrier.conflicts).toEqual([]);
    }
  });

/** A Run whose engine takes a message only by starting anew: a steer replaces its attempt. */
async function replaced(fixture: StoreFixture): Promise<Race> {
  const run = await fixture.startRunFixture("attempt-replaced");
  const { moduleDescriptors } = await fixture.database
    .selectFrom("runners")
    .select("moduleDescriptors")
    .where("id", "=", run.runnerId)
    .executeTakeFirstOrThrow();
  const agents = moduleDescriptors.agents!;
  await fixture.database
    .updateTable("runners")
    .set({
      capabilities: jsonValue(["attempts-v1"]),
      moduleDescriptors: jsonValue({
        agents: {
          ...agents,
          harnessDrivers: agents.harnessDrivers.map((driver) => ({ ...driver, steering: false })),
        },
      }),
    })
    .where("id", "=", run.runnerId)
    .execute();
  return {
    run: bound(run),
    change: async (store) => {
      const steer = await store.enqueueThreadInput({
        content: [{ type: "text", text: "Look in the other folder" }],
        idempotencyKey: "replace",
        policy: "steer",
        requestedBy: run.userId,
        source: { kind: "human" },
        threadId: run.threadId,
      });
      expect(steer.command?.type).toBe("run.restart");
    },
    made: writes("Insert", "run_attempts"),
  };
}

async function ended(fixture: StoreFixture): Promise<Race> {
  const run = bound(await fixture.startRunFixture("attempt-ended"));
  return {
    run,
    change: (store) => store.failRunForRefusedRunnerEvent({ ...run, message: "Not a report" }),
    made: writes("Update", "run_attempts"),
  };
}

async function sessionExpired(fixture: StoreFixture): Promise<Race> {
  return {
    run: bound(await fixture.startRunFixture("session-expired")),
    change: async (store) => {
      const { settled } = await store.recoverRunsWithExpiredExecutionBindings(
        new Date(Date.now() + 3_600_000),
      );
      expect(settled).toBe(1);
    },
    made: writes("Insert", "run_attempts"),
  };
}

async function assignmentCancelled(fixture: StoreFixture): Promise<Race> {
  const parent = await fixture.startRunFixture("assignment-cancelled");
  const { assignment, run } = await fixture.store.delegateThread({
    accessMode: "auto",
    createdBy: parent.userId,
    environmentId: parent.environmentId,
    harnessInstanceId: parent.harnessInstance.id,
    idempotencyKey: "assignment-cancelled-worker",
    modelSelection: testModelSelection,
    origin: { kind: "run", parentRunId: parent.run.id, parentThreadId: parent.thread.id },
    task: [{ type: "text", text: "Look" }],
    title: "Worker",
  });
  const worker = await startPersonalQueuedRunFixture(fixture.store, run.id, "worker-boot");
  return {
    run: { ...parent, ...worker, threadId: run.threadId },
    change: (store) =>
      store.cancelAssignment({
        assignmentId: assignment.id,
        actorRunId: parent.run.id,
        requestedBy: parent.userId,
        idempotencyKey: "cancel",
      }),
    made: writes("Update", "delegations"),
  };
}

const attachAnotherBoot = (store: OpensteerStore, { runnerId }: Bound) =>
  store.attachRunnerExecutions({
    dispatchingRunIds: [],
    executions: [],
    leaseExpiresAt: new Date(Date.now() + 60_000),
    runnerBootId: "another-boot",
    runnerId,
  });

async function anotherBoot(fixture: StoreFixture): Promise<Race> {
  const run = bound(await fixture.startRunFixture("another-boot"));
  return {
    run,
    change: (store) => attachAnotherBoot(store, run),
    made: writes("Insert", "run_attempts"),
  };
}

/** The Run was lost and is bound again: what its first binding still says is of no attempt now. */
async function anotherGeneration(fixture: StoreFixture): Promise<Race> {
  const task = await fixture.startRunFixture("another-generation");
  const run = bound(task);
  await fixture.database
    .updateTable("runners")
    .set({ capabilities: jsonValue(["earlier-boots-contained-v1"]) })
    .where("id", "=", run.runnerId)
    .execute();
  await attachAnotherBoot(fixture.store, run);
  const { id } = await fixture.database
    .selectFrom("commands")
    .select("id")
    .where("runId", "=", run.runId)
    .where("type", "=", "run.execute")
    .where("status", "=", "pending")
    .executeTakeFirstOrThrow();
  await fixture.store.claimCommand(id, "dispatch-again");
  return {
    run,
    change: async (store) => {
      const binding = await store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: task.harnessInstance.id,
        leaseTokenHash: "again",
        runnerBootId: "another-boot",
        runnerId: run.runnerId,
        runId: run.runId,
        threadId: run.threadId,
      });
      expect(binding.bindingGeneration).toBeGreaterThan(run.bindingGeneration);
    },
    made: writes("Update", "run_attempts"),
  };
}

const stale = "forbidden: Runner statement binding is no longer current";

describeStore("a tool report that comes alone", (it) => {
  it("looks at its attempt once, with its Run; reports together look twice for them all", async ({
    storeFixture: fixture,
  }) => {
    const alone = bound(await fixture.startRunFixture("looks-alone"));
    const one = async (next: Report) => {
      const inputs = await reportsOf(fixture, alone, [next]);
      return looks(() => report(fixture.store, inputs));
    };
    const once = { withTheRun: 1, again: 0 };
    const provisional = { ...started("a"), data: { ...started("a").data, provisional: true } };
    expect(await one(provisional)).toEqual(once);
    expect(await one(started("a"))).toEqual(once);
    expect(await one(completed("a"))).toEqual(once);
    expect(await callsOf(fixture, alone.runId)).toEqual(["a completed"]);

    const together = bound(await fixture.startRunFixture("looks-together"));
    const inputs = await reportsOf(fixture, together, [
      started("a"),
      completed("a"),
      started("b"),
      completed("b"),
    ]);
    expect(await looks(() => report(fixture.store, inputs))).toEqual({ withTheRun: 1, again: 1 });
    expect(await callsOf(fixture, together.runId)).toEqual(["a completed", "b completed"]);
  });

  describe.each([
    // The Runner winds a replaced attempt down, so what it still says is taken and left out.
    { what: "its attempt is replaced", prepare: replaced, after: "recorded", ends: "absorbed" },
    // An ended Run takes what comes next and keeps no receipt of it, but only one at a time.
    {
      what: "its attempt is ended",
      prepare: ended,
      after: "recorded",
      together: "undefined: A report recorded with others must follow the one before it",
      ends: undefined,
    },
    { what: "its session expires", prepare: sessionExpired, after: stale, ends: "applied" },
    {
      what: "its assignment is cancelled",
      prepare: assignmentCancelled,
      after: "forbidden: Tool call assignment was cancelled",
      ends: "applied",
    },
    { what: "its Runner starts again", prepare: anotherBoot, after: stale, ends: "applied" },
  ])("when $what", ({ prepare, after, together = after, ends }) => {
    it.for([
      { reports: "alone", more: [] },
      { reports: "with others", more: [thought("Then."), started("b")] },
    ])(
      "records nothing after it, and everything before it: $reports",
      async ({ more }, { storeFixture: fixture }) => {
        const race = await prepare(fixture);
        const { runId } = race.run;
        await report(fixture.store, await reportsOf(fixture, race.run, [started("open")]));
        const before = ["open open"];
        expect(await callsOf(fixture, runId)).toEqual(before);

        expect(await changeFirst(fixture, race, [started("a"), ...more])).toBe(
          more.length ? together : after,
        );
        const left = await callsOf(fixture, runId);
        expect(left.map((call) => call.split(" ")[0])).toEqual(["open"]);
        expect((await dispositionsOf(fixture, runId)).at(-1)).toBe(ends);
        // Nor does what it says next, of the call it had open.
        expect(
          await outcome(
            report(fixture.store, await reportsOf(fixture, race.run, [completed("open")])),
          ),
        ).toBe(after);
        expect(await callsOf(fixture, runId)).toEqual(left);
      },
    );

    it.for([
      { reports: "alone", more: [] },
      { reports: "with others", more: [thought("Then."), started("b")] },
    ])("records what it had read first: $reports", async ({ more }, { storeFixture: fixture }) => {
      const race = await prepare(fixture);
      const { runId } = race.run;
      expect(await reportFirst(fixture, race, [started("a"), ...more])).toBe("recorded");
      const calls = (await callsOf(fixture, runId)).map((call) => call.split(" ")[0]);
      expect(calls).toEqual(more.length ? ["a", "b"] : ["a"]);
      // And nothing once the change is made.
      const late = await reportsOf(fixture, race.run, [started("late")]);
      expect(await outcome(report(fixture.store, late))).toBe(after);
      expect((await callsOf(fixture, runId)).some((call) => call.startsWith("late"))).toBe(false);
    });
  });

  it("is refused for a binding that is over, before and after the Run is bound again", async ({
    storeFixture: fixture,
  }) => {
    const race = await anotherGeneration(fixture);
    expect(
      await outcome(report(fixture.store, await reportsOf(fixture, race.run, [started("a")]))),
    ).toBe(stale);
    expect(await changeFirst(fixture, race, [started("a")])).toBe(stale);
    expect(await callsOf(fixture, race.run.runId)).toEqual([]);
  });

  it("is recorded when only the evidence of its attempt's end is written beside it", async ({
    storeFixture: fixture,
  }) => {
    // The writers of that evidence do not take the deployment's sync lock.
    const run = bound(await fixture.startRunFixture("evidence"));
    const evidence = () =>
      fixture.database
        .selectFrom("runAttempts")
        .select(["status", "endedAt", "terminalEvidenceAt"])
        .where("runId", "=", run.runId)
        .executeTakeFirstOrThrow();
    const clear = () =>
      fixture.database
        .updateTable("runAttempts")
        .set({ connectionId: "connection", terminalEvidenceAt: null })
        .where("runId", "=", run.runId)
        .execute();
    await clear();

    // Written while the report waits for the Run: what it read of the attempt is older than that.
    const inputs = await reportsOf(fixture, run, [started("a")]);
    await asFirst(fixture, async (database) => {
      const written = Promise.withResolvers<void>();
      const commit = Promise.withResolvers<void>();
      const writer = database.transaction().execute(async (tx) => {
        await tx
          .selectFrom("runs")
          .select("id")
          .where("id", "=", run.runId)
          .forNoKeyUpdate()
          .execute();
        await recordRunNotAdmitted(tx, run.runId, run.bindingGeneration);
        written.resolve();
        await commit.promise;
      });
      let reported: Promise<string> | undefined;
      try {
        await Promise.race([written.promise, writer]);
        reported = outcome(report(fixture.store, inputs));
        await untilWaitingFor(theRun, fixture);
        commit.resolve();
        await writer;
        expect(await reported).toBe("recorded");
      } finally {
        commit.resolve();
        await Promise.allSettled([writer, reported]);
      }
    });
    expect(await evidence()).toMatchObject({ status: "current", endedAt: null });
    expect((await evidence()).terminalEvidenceAt).not.toBeNull();

    // And written after the report read it.
    await clear();
    const barrier = pauseAfterLock(fixture.database, readsTheRunWithItsAttempt);
    const second = outcome(
      report(new OpensteerStore(barrier.database), await reportsOf(fixture, run, [completed("a")])),
    );
    try {
      await barrier.reached;
      await fixture.store.recordRunNotAdmitted(run.runId, run.bindingGeneration);
    } finally {
      barrier.release();
    }
    expect(await second).toBe("recorded");
    expect((await evidence()).terminalEvidenceAt).not.toBeNull();
    expect(await callsOf(fixture, run.runId)).toEqual(["a completed"]);
  });

  it("leaves a group without an attempt when its own was replaced", async ({
    storeFixture: fixture,
  }) => {
    const race = await replaced(fixture);
    await race.change(fixture.store);
    // A replaced attempt still hands over what it thought, so the group goes on to its rows.
    const inputs = await reportsOf(fixture, race.run, [thought("So far."), started("a")]);
    expect(await looks(() => report(fixture.store, inputs))).toEqual({ withTheRun: 1, again: 1 });
    expect((await dispositionsOf(fixture, race.run.runId)).slice(-2)).toEqual([
      "applied",
      "absorbed",
    ]);
    expect(await callsOf(fixture, race.run.runId)).toEqual([]);
  });

  it("is looked at anew when it is handed in alone after its group failed", async ({
    storeFixture: fixture,
  }) => {
    const race = await replaced(fixture);
    const { runId } = race.run;
    // The last of them starts a call that has finished, so all three are left out.
    const inputs = await reportsOf(fixture, race.run, [started("a"), completed("a"), started("a")]);
    const all = "conflict: Tool call has already finished";
    expect(await outcome(fixture.store.commitRunnerEvents(inputs))).toBe(all);
    expect(await callsOf(fixture, runId)).toEqual([]);

    expect(await outcome(fixture.store.commitRunnerEvent(inputs[0]!))).toBe("recorded");
    expect(await callsOf(fixture, runId)).toEqual(["a open"]);
    await race.change(fixture.store);
    expect(await outcome(fixture.store.commitRunnerEvent(inputs[1]!))).toBe("recorded");
    expect((await dispositionsOf(fixture, runId)).at(-1)).toBe("absorbed");
    expect(await callsOf(fixture, runId)).toEqual(["a open"]);
  });
});
