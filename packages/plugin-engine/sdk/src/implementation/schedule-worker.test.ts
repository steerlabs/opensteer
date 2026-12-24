import { Clock, Effect } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { makeReactiveStore } from "@opensteer/plugin-engine-reactivity";
import { expect, it } from "vitest";
import type { PluginEngine } from "../contracts/pluginEngine.ts";
import { StorageError } from "../contracts/shared.ts";
import { WebhookSourceHost } from "../contracts/webhooks.ts";
import { startScheduleWorker } from "./schedule-worker.ts";

/** The worker over an engine that does what a test says, and when each of its passes ran. */
const worker = (
  options: {
    recover?: () => Effect.Effect<void, StorageError>;
    /** Whether a source is left due by each pass over the webhook sources. */
    sourceLeft?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const store = yield* makeReactiveStore({ namespace: "test" });
    const schedules: number[] = [];
    const sources: number[] = [];
    const now = Effect.map(Clock.currentTimeMillis, (time) => new Date(time));
    const engine = {
      scheduler: {
        recover: options.recover ?? (() => Effect.void),
        tick: () => Effect.map(Clock.currentTimeMillis, (time) => void schedules.push(time)),
        nextWake: Effect.succeed(null),
      },
      [WebhookSourceHost]: {
        tick: () =>
          Effect.gen(function* () {
            sources.push(yield* Clock.currentTimeMillis);
            yield* Effect.sleep(10);
            return false;
          }),
        nextWake: options.sourceLeft ? now : Effect.succeed(null),
      },
    } as unknown as PluginEngine;
    yield* startScheduleWorker(engine, store, () => Effect.void, {
      runner: "host",
      concurrency: 2,
      pollMilliseconds: 1_000,
    });
    return { schedules, sources };
  });
const onTestClock = <A, E>(test: Effect.Effect<A, E, never>) =>
  Effect.runPromise(test.pipe(Effect.provide(TestClock.layer())));

it("looks again every five seconds for a webhook source a failed pass left due", () =>
  onTestClock(
    Effect.gen(function* () {
      const { sources } = yield* worker({ sourceLeft: true });
      yield* TestClock.adjust(20_000);
      expect(sources).toEqual([0, 5_010, 10_020, 15_030]);
    }).pipe(Effect.scoped),
  ));

it("runs schedules once a recovery that failed at the start goes through", () =>
  onTestClock(
    Effect.gen(function* () {
      let failures = 2;
      const { schedules } = yield* worker({
        recover: () => (failures-- > 0 ? Effect.fail(new StorageError()) : Effect.void),
      });
      yield* TestClock.adjust(1_999);
      expect(schedules).toEqual([]);
      yield* TestClock.adjust(1);
      expect(schedules).toEqual([2_000]);
    }).pipe(Effect.scoped),
  ));
