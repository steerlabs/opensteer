/** A Node host delivers due events in its own scope, and deletes those past retention. */
import { Effect } from "effect";
import type { ReactiveStore } from "@opensteer/plugin-engine-reactivity";
import { traceFailure } from "@opensteer/plugin-engine-telemetry/failed-span";
import type { PluginEngine } from "../contracts/pluginEngine.ts";
import { ScheduleHostReady } from "../contracts/schedule-worker.ts";
import { workLoop } from "./work-loop.ts";

/** Deliveries per pass; a full pass runs again at once. */
const batch = 32;

/** Run until the scope closes. Each emit also attempts its deliveries at once. */
export const deliverEvents = (pluginEngine: PluginEngine, store: Pick<ReactiveStore, "changes">) =>
  Effect.gen(function* () {
    yield* Effect.flatten(ScheduleHostReady);
    return yield* workLoop(store, {
      tables: ["events", "eventDeliveries", "eventSubscriptions"],
      pass: pluginEngine.events.deliver({ maxDeliveries: batch }).pipe(
        Effect.repeat({ while: (more) => more }),
        Effect.andThen(pluginEngine.events.nextWake),
        // A pass that finds nothing to deliver records nothing. One that fails is still a trace
        // of its own.
        Effect.withTracerEnabled(false),
        traceFailure("events.dispatch"),
      ),
      failure: "Event delivery failed",
      every: "2 seconds",
    });
  });
