/** A Node host owns the loops and every in-flight task in its existing Effect scope. */
import { WebhookSourceHost } from "../contracts/webhooks.ts";
import { Effect, Queue, Schema, Semaphore } from "effect";
import type { ReactiveStore } from "@opensteer/plugin-engine-reactivity";
import { traceFailure } from "@opensteer/plugin-engine-telemetry/failed-span";
import type { PluginEngine } from "../contracts/pluginEngine.ts";
import type { ScheduleAuthority, ScheduleDispatch } from "../contracts/scheduler.ts";
import { ScheduleHostReady, ScheduleWorkerOptions } from "../contracts/schedule-worker.ts";
import { wakeSignal, workLoop } from "./work-loop.ts";

/** Start the scoped loops and return a bounded wake signal for committed webhook source changes. */
export const startScheduleWorker = (
  pluginEngine: PluginEngine,
  store: Pick<ReactiveStore, "changes">,
  authorize: (target: ScheduleAuthority) => Effect.Effect<void, Error>,
  options: ScheduleWorkerOptions,
  dispatch?: ScheduleDispatch,
) =>
  Effect.gen(function* () {
    const config = yield* Schema.decodeUnknownEffect(ScheduleWorkerOptions)(options);
    const scope = yield* Effect.scope;
    const pool = yield* Semaphore.make(config.concurrency);
    const sourcesChanged = yield* wakeSignal;
    const tick = pluginEngine.scheduler
      .tick({
        runner: config.runner,
        maxCandidates: config.concurrency,
        authorize,
        ...(dispatch ? { dispatch } : {}),
        // Each operation a pass finds is one trace, rooted in a dispatch as a Cloud
        // coordinator's pass is.
        execute: (operation) =>
          pool
            .withPermitsIfAvailable(1)(
              operation.pipe(Effect.withSpan("schedule.dispatch"), Effect.withTracerEnabled(true)),
            )
            .pipe(Effect.asVoid),
      })
      .pipe(
        // A pass that finds nothing to run records nothing. One that fails is still a trace of
        // its own.
        Effect.withTracerEnabled(false),
        traceFailure("schedule.dispatch"),
        Effect.catch(() => Effect.logError("Scheduled dispatch failed")),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    // Ends the runs of an engine that stopped, before any new one starts under the same name.
    let recovered = false;
    const recover = Effect.suspend(() =>
      recovered
        ? Effect.void
        : Effect.map(pluginEngine.scheduler.recover(config.runner, dispatch), () => {
            recovered = true;
          }),
    );
    const sources = workLoop(store, {
      tables: ["webhookSources"],
      pass: pluginEngine[WebhookSourceHost].tick(config.concurrency).pipe(
        Effect.withSpan("schedule.dispatch"),
        // A full batch of saved intent runs again at once.
        Effect.repeat({ while: (more) => more }),
        Effect.andThen(Effect.withTracerEnabled(pluginEngine[WebhookSourceHost].nextWake, false)),
      ),
      failure: "Webhook source dispatch failed",
      every: "5 seconds",
      asked: sourcesChanged,
    });
    const schedules = workLoop(store, {
      tables: ["schedules", "scheduledRuns"],
      pass: recover.pipe(
        Effect.andThen(tick),
        Effect.andThen(Effect.withTracerEnabled(pluginEngine.scheduler.nextWake, false)),
      ),
      failure: "Scheduled dispatch failed",
      every: config.pollMilliseconds,
    });
    for (const loop of [sources, schedules])
      yield* Effect.flatten(ScheduleHostReady).pipe(Effect.andThen(loop), Effect.forkIn(scope));
    return { wakeWebhookSources: Queue.offer(sourcesChanged, undefined).pipe(Effect.asVoid) };
  });
