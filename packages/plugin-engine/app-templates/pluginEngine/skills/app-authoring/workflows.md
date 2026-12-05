## Workflows

Register `workflow({ input, output?, description? }, async (ctx, input) => ...)`
under `workflows` in `defineApp`. Query `framework.describe` for
`apps.workflow`, `WorkflowStep`, and `WorkflowControls`.

- **Context & scopes**: external handlers use `WorkflowContext<typeof requirements>`
  (caller-started) or `WorkflowContext<typeof requirements, "app">` (started by
  app-scope work such as an app schedule; steps have no `user`). The workflow
  body receives only `runId` and `step`—never `ctx.sql`, accounts, or `elicit`.
- **Steps & determinism**:
  - `step.do(name, options?, async (ctx) => value)` runs external work with
    fresh accounts, `fetch`, `signal`, and a stable `idempotencyKey`. Throw
    `NonRetryableError` for permanent failure; return bounded JSON or `null`.
  - `step.runQuery` / `step.runMutation` invoke operations also registered in
    the app's `tools` router. **A mutation executed as a workflow step must
    perform all SQL writes inside a single `ctx.sql.transaction(...)`** (which
    also records the step receipt so retries never repeat writes); writes
    outside it or a second transaction fail the step. External writes still need
    idempotency.
  - `step.sleep` / `step.sleepUntil` pause durably. Keep time reads, randomness,
    and I/O inside steps so replays stay deterministic. `Promise.all` works for
    independent steps. Runs pin deployed code and account IDs while resolving
    fresh credentials per step.
- **Controls & limits**: mutations and webhooks can call `ctx.workflows.start`
  and `terminate`; queries also have `get` and `list`. Controls cannot target
  other apps, and `start` is never part of a SQL transaction.
  - Bounds: workflow/step names 1–200 chars, `start` input ≤1 MiB JSON, `key`
    1–128 chars, `list` limit 1–100 (default 20).
  - Starting with the same `key` and input returns the existing run; same `key`
    with different input fails with `WorkflowFailure` (`reason: "conflict"`).
    `reason: "input"` fails before any run starts. A `start` failure with
    `reason: "engine"` and `retryable: false` may still have started a run—retry
    with the same `key` and input, or inspect `list`, before starting an unkeyed
    run.
  - Management SDK namespace is `pluginEngine.apps.workflowRuns` (discovery via
    `pluginEngine.apps.workflows.list`), not `pluginEngine.workflowRuns`.
- **Unsupported in V1**: webhook/event waits, durable human-input requests,
  restart helpers, and live `elicit` (background runs keep approval rules and
  fail if live input is required).

## Scheduled mutations

Declare `schedules` referencing mutations mounted once in the app's static
`tools` router (outside dynamic routers). Query `framework.describe` for
`apps.appInterval`, `apps.appCron`, `apps.userInterval`, and `apps.userCron`.

- **`appInterval` / `appCron`**: one schedule for the app, enabled by an editor,
  running without a caller (`ctx.app.accounts` only). Its mutation must declare
  no `approval` and either take no parameters or type its context as
  `MutationContext<typeof requirements, "app">`. An unannotated `ctx` defaults
  to caller scope and fails typechecking; explicit `mutation<Input, Output>(...)`
  also defaults to caller scope unless the `"app"` context is passed as the
  third type argument. Any workflow it starts must use
  `WorkflowContext<typeof requirements, "app">`.
- **`userInterval` / `userCron`**: one optional copy per member, running with
  their linked accounts (`ctx.user.accounts`).

```ts
import {
  appInterval,
  defineApp,
  mutation,
  object,
  router,
  string,
  userCron,
  type MutationContext,
} from "apps";

const requirements = {};

const record = mutation(
  { input: object({ message: string() }) },
  async (ctx: MutationContext<typeof requirements, "app">, { message }) =>
    ctx.sql.exec("INSERT INTO notes (message) VALUES (?) RETURNING message", message).one(),
);

export default defineApp(requirements, {
  tools: router({ record }),
  schedules: {
    heartbeat: appInterval({ minutes: 5 }, record, { message: "Heartbeat" }),
    morning: userCron({ expression: "0 9 * * MON-FRI", timezone: "America/Los_Angeles" }, record, {
      message: "Morning",
    }),
  },
});
```

- **Timing & execution**: intervals take one positive integer unit (`seconds`,
  `minutes`, or `hours`) totaling ≥60 seconds (shorter fails app evaluation).
  Cron expressions are 5-field and default to UTC. Inputs are validated during
  app evaluation.
- **Lifecycle**: schedules start paused (enable or trigger "Run now" via UI or
  management tools). Only one run is active per schedule; overdue ticks coalesce
  into one run. Missing plain account requirements skip ticks ("Account
  required") until linked. No automatic retries, checkpoints, or replay.
- **User schedule approvals**: default `automatic` approves using the saved
  schedule authorization (explicit denials still block). `browser` mode queues
  requests on the Approvals page for the signed-in user (agents cannot answer);
  requests expire after 15 minutes and occupy the active slot while pending.
  `elicit` is unsupported.
