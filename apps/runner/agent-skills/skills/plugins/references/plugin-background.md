# Scheduled jobs and workflows

The [notes plugin](../samples/notes/index.ts) archives at 09:00 UTC. `ClusterCron` comes from `effect/cluster` and `Cron` from `effect`. Use a stable name, six fields including seconds and an explicit time zone. Merge the job Layer into `app`.

<!-- sample: notes/index.ts -->

```ts
const archive = ClusterCron.make({
  name: "archive",
  cron: Cron.parseUnsafe("0 0 9 * * *", "UTC"),
  execute: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE notes SET archived = 1 WHERE archived = 0`;
  }).pipe(Effect.orDie),
});
```

A job has no current caller. Use an app account or iterate a declared user slot's `all` stream. A scheduled poll can record the last processed item in SQLite when a service would otherwise need an inbound webhook. Make repeated deliveries safe, especially when an external request may already have succeeded.

## Work that can sleep and resume

Import `Activity`, `DurableClock`, `Workflow` and `WorkflowEngine` from `effect/workflow`. The workflow below runs once per distinct day key. Its Layer is merged alongside the server and job.

<!-- sample: notes/index.ts -->

```ts
const Report = Workflow.make("Report", {
  payload: { day: Schema.String },
  idempotencyKey: ({ day }) => day,
});
const report = Report.toLayer(({ day }) =>
  Effect.gen(function* () {
    const started = yield* Activity.make({
      name: "started",
      success: Schema.Finite,
      execute: Clock.currentTimeMillis,
    });
    yield* DurableClock.sleep({ name: "pause", duration: "1 hour" });
    yield* Activity.make({ name: "record", execute: Effect.log(day, started) });
  }),
);
```

A workflow replays from the beginning. Give activities and sleeps stable names. Read time, randomness and external data inside activities. A completed activity's result is reused. An interrupted activity can run again, so use a stable idempotency key for an outside write. Keep the names and result schemas of running work compatible across updates.

An agent cannot start this workflow through `workflow.start`. A tool or job can call `Report.execute`. [The tool](../samples/notes/index.ts) declares `WorkflowEngine.WorkflowEngine` as a dependency and passes `{ discard: true }` to get the run ID without waiting. `plugin_resources` shows runs. To run a single job in a draft use `{job:"archive"}` in `opensteer_plugin_try`. To advance time use [apps/testing](plugin-testing.md).
