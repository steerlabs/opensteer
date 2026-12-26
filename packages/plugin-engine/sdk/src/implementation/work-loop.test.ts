import { Clock, Effect, Fiber, Queue } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { makeReactiveStore } from "@opensteer/plugin-engine-reactivity";
import { describe, expect, it } from "vitest";
import { alreadyDue, wakeSignal, watchOpenWork, workLoop } from "./work-loop.ts";

const every = 1_000;
const recovery = 5 * 60_000;
/** Every timer is the test's, and every write goes through the store that announces it. */
const onTestClock = <A, E>(test: Effect.Effect<A, E, never>) =>
  Effect.runPromise(test.pipe(Effect.provide(TestClock.layer())));

/** A loop over `items` with a time each, and when each pass ran. */
const fixture = (options: { pass?: () => Effect.Effect<Date | null, Error> } = {}) =>
  Effect.gen(function* () {
    const store = yield* makeReactiveStore({ namespace: "test" });
    const passes: number[] = [];
    const due = new Set<number>();
    const ran: { due: number; at: number }[] = [];
    const next = () => (due.size === 0 ? null : new Date(Math.min(...due)));
    const asked = yield* wakeSignal;
    const run = workLoop(store, {
      tables: ["work"],
      pass: Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        passes.push(at);
        for (const time of due)
          if (time <= at) {
            due.delete(time);
            ran.push({ due: time, at });
          }
        return yield* options.pass?.() ?? Effect.succeed(next());
      }),
      failure: "Test work failed",
      every,
      asked,
    });
    const commit = (...tables: string[]) => store.write(tables, Effect.void);
    return {
      run,
      wake: Queue.offer(asked, undefined),
      passes,
      due,
      ran,
      commit,
      save: (time: number) =>
        store.write(
          ["work"],
          Effect.sync(() => void due.add(time)),
        ),
    };
  });

describe("workLoop", () => {
  it("passes at the start, then only for a commit, a time or a request", () =>
    onTestClock(
      Effect.gen(function* () {
        const { run, wake, passes, commit, save, ran } = yield* fixture();
        yield* Effect.forkChild(run);
        yield* TestClock.adjust(60_000);
        expect(passes).toEqual([0]);
        yield* commit("other");
        yield* TestClock.adjust(1_000);
        expect(passes).toEqual([0]);
        yield* commit("work");
        yield* TestClock.adjust(0);
        expect(passes).toEqual([0, 61_000]);
        yield* save(100_500);
        yield* TestClock.adjust(100_000 - 61_000);
        expect(ran).toEqual([]);
        yield* TestClock.adjust(500);
        expect(ran).toEqual([{ due: 100_500, at: 100_500 }]);
        yield* TestClock.adjust(10_000);
        const before = passes.length;
        yield* wake;
        yield* TestClock.adjust(0);
        expect(passes.slice(before)).toEqual([110_500]);
      }).pipe(Effect.scoped),
    ));

  it("gives commits made during a pass one more pass, which sees them all", () =>
    onTestClock(
      Effect.gen(function* () {
        let commits = 0;
        const seen: number[] = [];
        const { run, passes, commit } = yield* fixture({
          pass: () =>
            Effect.gen(function* () {
              // What this pass read, before it waits and others write.
              seen.push(commits);
              yield* Effect.sleep(300);
              return null;
            }),
        });
        yield* Effect.forkChild(run);
        yield* TestClock.adjust(100);
        for (let write = 0; write < 2; write++)
          yield* commit("work").pipe(Effect.tap(() => Effect.sync(() => (commits += 1))));
        yield* TestClock.adjust(60_000);
        expect(seen).toEqual([0, 2]);
        expect(passes).toHaveLength(2);
      }).pipe(Effect.scoped),
    ));

  it("finds work whose commit was never announced", () =>
    onTestClock(
      Effect.gen(function* () {
        const { run, due, ran } = yield* fixture();
        yield* Effect.forkChild(run);
        yield* TestClock.adjust(every);
        // The write applied, but its answer was lost with the connection: the store said nothing.
        due.add(0);
        yield* TestClock.adjust(recovery - 1);
        expect(ran).toEqual([]);
        yield* TestClock.adjust(1);
        expect(ran).toEqual([{ due: 0, at: every + recovery }]);
      }).pipe(Effect.scoped),
    ));

  it("tries a failed pass again, and never passes more often than its pause", () =>
    onTestClock(
      Effect.gen(function* () {
        let failures = 3;
        const failing = yield* fixture({
          pass: () =>
            failures-- > 0 ? Effect.fail(new Error("Database unavailable")) : Effect.succeed(null),
        });
        yield* Effect.forkChild(failing.run);
        yield* TestClock.adjust(30_000);
        expect(failing.passes).toEqual([0, 1_000, 2_000, 3_000]);

        // Work that stays due, in a pass that also writes each time.
        const store = yield* makeReactiveStore({ namespace: "test" });
        let passes = 0;
        const stuck = workLoop(store, {
          tables: ["work"],
          pass: store
            .write(
              ["work"],
              Effect.sync(() => (passes += 1)),
            )
            .pipe(Effect.as(alreadyDue)),
          failure: "Test work failed",
          every,
          asked: yield* wakeSignal,
        });
        yield* Effect.forkChild(stuck);
        yield* TestClock.adjust(10_000);
        expect(passes).toBe(11);
      }).pipe(Effect.scoped),
    ));

  it("starts work soon after a computer that slept past its time wakes", () =>
    onTestClock(
      Effect.gen(function* () {
        let slept = 0;
        const timers = yield* Clock.Clock;
        // Timers stand still while the computer sleeps, and the clock does not.
        const clock: Clock.Clock = {
          ...timers,
          sleep: timers.sleep.bind(timers),
          currentTimeMillisUnsafe: () => timers.currentTimeMillisUnsafe() + slept,
          currentTimeMillis: Effect.map(timers.currentTimeMillis, (time) => time + slept),
        };
        const { run, save, ran } = yield* fixture();
        yield* save(3_600_000);
        yield* Effect.forkChild(run.pipe(Effect.provideService(Clock.Clock, clock)));
        yield* TestClock.adjust(60_000);
        slept = 8 * 3_600_000;
        yield* TestClock.adjust(every);
        expect(ran).toEqual([{ due: 3_600_000, at: 61_000 + slept }]);
      }).pipe(Effect.scoped),
    ));

  it("stops with its scope", () =>
    onTestClock(
      Effect.gen(function* () {
        const { run, commit, passes } = yield* fixture();
        const fiber = yield* Effect.forkChild(run);
        yield* TestClock.adjust(every);
        yield* Fiber.interrupt(fiber);
        yield* commit("work");
        yield* TestClock.adjust(recovery * 2);
        expect(passes).toEqual([0]);
      }).pipe(Effect.scoped),
    ));
});

describe("watchOpenWork", () => {
  it("looks on while work is open, and otherwise waits for a commit", () =>
    onTestClock(
      Effect.gen(function* () {
        const store = yield* makeReactiveStore({ namespace: "test" });
        const looks: number[] = [];
        let open = true;
        yield* Effect.forkChild(
          watchOpenWork(store, {
            tables: ["work"],
            look: Effect.gen(function* () {
              looks.push(yield* Clock.currentTimeMillis);
              return open;
            }),
            failure: "Test look failed",
            every: 5_000,
          }),
        );
        yield* TestClock.adjust(12_000);
        expect(looks).toEqual([0, 5_000, 10_000]);
        open = false;
        yield* TestClock.adjust(48_000);
        expect(looks).toEqual([0, 5_000, 10_000, 15_000]);
        // Whoever opened it is dispatching it now: the first look comes a pause later.
        yield* store.write(["work"], Effect.void);
        yield* TestClock.adjust(4_999);
        expect(looks).toHaveLength(4);
        yield* TestClock.adjust(1);
        expect(looks).toHaveLength(5);
      }).pipe(Effect.scoped),
    ));
});
