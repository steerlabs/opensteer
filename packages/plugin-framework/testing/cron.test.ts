import { expect, it } from "@effect/vitest";
import * as Testing from "apps/testing";
import { Cron, DateTime, Effect, Layer } from "effect";
import { ClusterCron } from "effect/cluster";
import { makeRecorder } from "../src/internal/records.ts";

it.effect("manual and scheduled runs share the serial job's Effect address and slot keys", () =>
  Effect.gen(function* () {
    const start = Date.UTC(2026, 0, 1);
    const slots: string[] = [];
    const recorder = makeRecorder({ now: () => start });
    const job = ClusterCron.make({
      name: "serial",
      cron: Cron.parseUnsafe("0 * * * * *", "UTC"),
      calculateNextRunFromPrevious: true,
      execute: Effect.map(ClusterCron.CurrentScheduledTime, (slot) => {
        slots.push(DateTime.formatIso(slot));
      }),
    }).pipe(Layer.provide(recorder.layer));
    const app = yield* Testing.make(job, { now: start });
    yield* app.settle;
    expect(yield* recorder.runJob("serial")).toMatchObject({ ok: true });
    yield* app.advance("1 minute");
    expect(slots).toEqual(["2026-01-01T00:00:00.000Z", "2026-01-01T00:01:00.000Z"]);
    expect(recorder.take()?.runs.map((run) => run.status)).toEqual([
      "running",
      "completed",
      "running",
      "completed",
    ]);
  }),
);
