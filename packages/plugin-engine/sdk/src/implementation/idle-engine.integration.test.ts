import { Clock, Deferred, Effect, Layer, ManagedRuntime, Redacted, type Scope } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgliteClient } from "@effect/sql-pglite";
import { Digest, SecureRandom } from "effect/crypto";
import { pgliteLayer } from "@opensteer/plugin-engine-database/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPluginEngine,
  makePluginEngineStorage,
  RepositoryHost,
  runtimeAdapter,
  WorkflowHost,
} from "../core.ts";
import { deliverEvents, startScheduleWorker, watchOpenWork } from "../scheduling.ts";
import type { ScheduleDispatch } from "../contracts/scheduler.ts";
import { memoryRegistry, memoryRepositories } from "../testing.ts";
import { markdownRefusals } from "../markdown.ts";
import { memoryBlobStore } from "./memory-blobs.ts";

const services = Layer.mergeAll(
  NodeServices.layer,
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
  pgliteLayer(),
);
// Starting a database costs more than every test here, so they share one.
const shared = ManagedRuntime.make(services);
beforeAll(
  () =>
    shared.runPromise(
      Effect.flatMap(makePluginEngineStorage({ provider: "postgresql" }), ({ migrate }) => migrate),
    ),
  60_000,
);
afterAll(() => shared.dispose());
beforeEach(() =>
  shared.runPromise(
    Effect.flatMap(PgliteClient.PgliteClient, ({ pglite }) =>
      Effect.promise(() =>
        pglite.exec(
          "TRUNCATE plugin_engine_schedules, plugin_engine_scheduled_runs, plugin_engine_events",
        ),
      ),
    ),
  ),
);
const refused = () => Effect.die(new Error("No plugin code runs here"));

/** Every loop the Home's engine runs, over a real database whose statements are counted. */
const idleEngine = Effect.gen(function* () {
  const { pglite } = yield* PgliteClient.PgliteClient;
  const statements: string[] = [];
  let running = 0;
  const { query: original } = pglite;
  const query = original.bind(pglite);
  yield* Effect.addFinalizer(() => Effect.sync(() => (pglite.query = original)));
  pglite.query = (async (...args: Parameters<typeof query>) => {
    statements.push(args[0]);
    running += 1;
    try {
      return await query(...args);
    } finally {
      running -= 1;
    }
  }) as typeof pglite.query;
  const database = yield* makePluginEngineStorage({ provider: "postgresql" });
  const engine = yield* createPluginEngine({
    database,
    secret: Redacted.make("a1".repeat(32)),
    git: memoryRepositories(),
    markdown: markdownRefusals,
    blobs: memoryBlobStore(),
    registry: memoryRegistry(),
    runtime: runtimeAdapter({
      build: refused,
      inspect: refused,
      call: refused,
      query: refused,
      mutate: refused,
      webhook: refused,
      workflow: refused,
    } as unknown as Parameters<typeof runtimeAdapter>[0]),
    workflows: { start: refused, status: refused, terminate: refused },
    events: { sender: { send: refused }, authorize: refused },
  });
  /** Until no statement has run for a few turns, as one pass asks several in a row. */
  const settled = Effect.promise(async () => {
    for (let quiet = 0; quiet < 5; quiet = running > 0 ? 0 : quiet + 1)
      await new Promise((resolve) => setImmediate(resolve));
  });
  return {
    database,
    engine,
    statements,
    sql: (text: string) => Effect.promise(() => query(text)),
    start: Effect.fnUntraced(function* (dispatch?: ScheduleDispatch) {
      const store = database.reactivity;
      yield* startScheduleWorker(
        engine,
        store,
        () => Effect.void,
        { runner: "host", concurrency: 2, pollMilliseconds: 1_000 },
        dispatch,
      );
      yield* Effect.forkScoped(deliverEvents(engine, store));
      yield* Effect.forkScoped(
        watchOpenWork(store, {
          tables: ["apps"],
          look: engine[RepositoryHost].recover,
          failure: "App repository recovery failed",
          every: "10 seconds",
        }),
      );
      yield* Effect.forkScoped(
        watchOpenWork(store, {
          tables: ["workflowRuns"],
          look: engine[WorkflowHost].reconcile,
          failure: "Workflow reconciliation failed",
          every: "5 seconds",
        }),
      );
      yield* settled;
    }),
    settled,
    /** In steps, letting the database answer what each step asked it. */
    pass: (seconds: number, step = 1) =>
      Effect.gen(function* () {
        for (let passed = 0; passed < seconds; passed += step) {
          yield* TestClock.adjust(step * 1_000);
          yield* settled;
        }
      }),
  };
});
const onTestClock = <A, E>(
  test: Effect.Effect<A, E, Layer.Success<typeof services> | Scope.Scope>,
) => shared.runPromise(test.pipe(Effect.scoped, Effect.provide(TestClock.layer())));
const schedule = (id: string, nextAt: string, activeRun = "NULL") =>
  `INSERT INTO plugin_engine_schedules
    (id, app, owner, name, timing, enabled, next_at, active_run, revision)
  VALUES ('${id}', 'app_gone', 'owner', '${id}', '{"kind":"interval","milliseconds":3600000}', true,
    '${nextAt}', ${activeRun}, '${id}')`;
const at = (milliseconds: number) => new Date(milliseconds).toISOString().replace("Z", "");

const day = Date.UTC(2026, 0, 1);
/** A run of `schedule(id)` that waits for the person's approval in the Home. */
const waitingRun = (id: string) =>
  `INSERT INTO plugin_engine_scheduled_runs
    (id, schedule_id, app, owner, name, status, scheduled_at, started_at, expires_at, runner, revision)
  VALUES ('run_${id}', '${id}', 'app_gone', 'owner', '${id}', 'awaiting-approval',
    '${at(day)}', '${at(day)}', '${at(day + 86_400_000)}', 'host', 'run_${id}')`;

describe("an engine with nothing to do", () => {
  it("asks the database for almost nothing in an hour", () =>
    onTestClock(
      Effect.gen(function* () {
        const { start, pass, statements, sql } = yield* idleEngine;
        yield* TestClock.setTime(day);
        // Enabled, and not due in this hour. Its time is known, so nothing looks for it.
        yield* sql(schedule("later", at(day + 2 * 3_600_000)));
        yield* start();
        yield* pass(30);
        statements.length = 0;
        yield* pass(3_600, 20);
        // Polling made about 31,000. What is left is the look every five minutes for a commit
        // that was never announced.
        expect(statements.length).toBeLessThan(300);
        expect(statements.filter((text) => !/^\s*select/iu.test(text))).toEqual([]);
      }),
    ));

  it("runs a schedule at its time, and one saved meanwhile at once", () =>
    onTestClock(
      Effect.gen(function* () {
        const { start, sql, database, pass, settled } = yield* idleEngine;
        yield* TestClock.setTime(day);
        const due = day + 20 * 60_000 + 250;
        yield* sql(schedule("timed", at(due)));
        yield* start();
        const enabled = (id: string) =>
          Effect.map(sql(`SELECT enabled FROM plugin_engine_schedules WHERE id = '${id}'`), (row) =>
            (row.rows as { enabled: boolean }[]).map((found) => found.enabled),
          );
        yield* pass(20 * 60, 20);
        expect(yield* enabled("timed")).toEqual([true]);
        yield* TestClock.adjust(250);
        yield* settled;
        // Its app is gone, so running it retires it.
        expect(yield* enabled("timed")).toEqual([false]);
        yield* pass(5);

        // The engine's own write, as every operation and callback makes it.
        yield* sql(schedule("saved", at(day + 24 * 3_600_000)));
        yield* database.orm("4.0.18").updateMany("schedules", {
          where: (b) => b("id", "=", "saved"),
          set: { nextAt: new Date(yield* Clock.currentTimeMillis) },
        });
        yield* settled;
        expect(yield* enabled("saved")).toEqual([false]);
      }),
    ));

  it("ends work a stopped engine left claimed, and deletes events when their time is over", () =>
    onTestClock(
      Effect.gen(function* () {
        const { start, sql, pass } = yield* idleEngine;
        yield* TestClock.setTime(day);
        yield* sql(schedule("claimed", at(day + 3_600_000), "'run_claimed'"));
        yield* sql(`INSERT INTO plugin_engine_scheduled_runs
            (id, schedule_id, app, owner, name, status, scheduled_at, started_at, runner, revision)
          VALUES ('run_claimed', 'claimed', 'app_gone', 'owner', 'claimed', 'running', '${at(day)}',
            '${at(day)}', 'host', 'run_claimed')`);
        // Three days old in ten minutes.
        yield* sql(`INSERT INTO plugin_engine_events
            (id, app, name, event_id, accounts, occurred_at, encrypted, created_at)
          VALUES ('evr_old', 'app_gone', 'old', 'old', '[]', '${at(day)}', '\\x00',
            '${at(day - 3 * 86_400_000 + 600_000)}')`);
        yield* start();
        const rows = (text: string) => Effect.map(sql(text), (result) => result.rows);
        expect(yield* rows("SELECT status, failure FROM plugin_engine_scheduled_runs")).toEqual([
          { status: "interrupted", failure: "RunnerStopped" },
        ]);
        expect(yield* rows("SELECT active_run FROM plugin_engine_schedules")).toEqual([
          { active_run: null },
        ]);
        yield* pass(595, 5);
        expect(yield* rows("SELECT id FROM plugin_engine_events")).toHaveLength(1);
        yield* pass(10, 5);
        expect(yield* rows("SELECT id FROM plugin_engine_events")).toHaveLength(0);
      }),
    ));

  it("runs an approved schedule as soon as a run that held its place ends", () =>
    onTestClock(
      Effect.gen(function* () {
        const { start, sql, pass } = yield* idleEngine;
        yield* TestClock.setTime(day);
        for (const id of ["first", "second", "third"]) {
          yield* sql(schedule(id, at(day + 3_600_000), `'run_${id}'`));
          yield* sql(waitingRun(id));
        }
        const decided = new Set(["run_first", "run_second"]);
        const settled: { id: string; at: number }[] = [];
        // The person's two other runs hold both places: each has committed its end, and tells the
        // Home of it, which is slow to answer.
        const slow = yield* Deferred.make<void>();
        yield* start({
          decided: (runs) =>
            Effect.sync(() => runs.map(({ id }) => id).filter((id) => decided.has(id))),
          execute: () => Effect.die(new Error("Its app is gone")),
          settled: ({ id }) =>
            Effect.gen(function* () {
              settled.push({ id, at: (yield* Clock.currentTimeMillis) - day });
              if (id !== "run_third") yield* Deferred.await(slow);
            }),
        });
        yield* pass(2);
        expect(settled.map(({ id }) => id).sort()).toEqual(["run_first", "run_second"]);
        decided.add("run_third");
        yield* pass(5);
        expect(settled).toHaveLength(2);
        yield* Deferred.succeed(slow, undefined);
        yield* pass(2);
        expect(settled[2]).toEqual({ id: "run_third", at: expect.any(Number) });
        expect(settled[2]!.at).toBeLessThanOrEqual(8_000);
      }),
    ));

  it("runs an approved schedule at once though the clock was set back while it waited", () =>
    onTestClock(
      Effect.gen(function* () {
        const { start, sql, pass } = yield* idleEngine;
        yield* TestClock.setTime(day);
        yield* sql(schedule("only", at(day + 3_600_000), "'run_only'"));
        yield* sql(waitingRun("only"));
        let setBack = 0;
        const timers = yield* Clock.Clock;
        const clock: Clock.Clock = {
          ...timers,
          sleep: timers.sleep.bind(timers),
          currentTimeMillisUnsafe: () => timers.currentTimeMillisUnsafe() - setBack,
          currentTimeMillis: Effect.map(timers.currentTimeMillis, (time) => time - setBack),
        };
        let approved = false;
        const settled: string[] = [];
        yield* start({
          decided: (runs) => Effect.sync(() => (approved ? runs.map(({ id }) => id) : [])),
          execute: () => Effect.die(new Error("Its app is gone")),
          settled: ({ id }) => Effect.sync(() => void settled.push(id)),
        }).pipe(Effect.provideService(Clock.Clock, clock));
        yield* pass(2);
        setBack = 3_600_000;
        approved = true;
        yield* pass(2);
        expect(settled).toEqual(["run_only"]);
      }),
    ));
});
