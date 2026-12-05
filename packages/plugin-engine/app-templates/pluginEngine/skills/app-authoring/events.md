## Events

Declare events in the first argument to `defineApp` (`events`) and emit
occurrences from mutations and webhook handlers via `ctx.events.emit`.
PluginEngine stores, matches, signs, and delivers them without exposing
subscribers to app code. Query `framework.describe("apps.event")` for exact
types.

```ts
import {
  defineApp,
  event,
  mutation,
  number,
  object,
  router,
  string,
  type MutationContext,
} from "apps";

const issueOpened = event({
  description: "An issue was opened in a repository.",
  filters: { repo: string() },
  payload: object({ title: string(), number: number() }),
});
const requirements = { events: { "issue.opened": issueOpened } };

const openIssue = mutation(
  { input: object({ repo: string(), title: string() }) },
  async (ctx: MutationContext<typeof requirements>, input) => {
    const number = 1; // persist with ctx.sql first
    ctx.events.emit(
      "issue.opened",
      { title: input.title, number },
      { filters: { repo: input.repo } },
    );
    return number;
  },
);

export default defineApp(requirements, { tools: router({ openIssue }) });
```

## Declaration and emit rules

- **Names & descriptions**: dotted lowercase words, ≤64 chars (e.g.
  `issue.opened`; subscribers see `<app slug>.<name>`). `description` is
  1–1,000 chars.
- **Filters**: scalar only (`string`, `number`, `boolean`, or `literal`);
  `.optional()` is rejected. Subscribers match on exact equality for any subset
  of declared filters; every emit must supply all declared filters.
- **Emit context & options**: available in mutations and webhooks only (not
  queries). Optional `id` deduplicates provider redeliveries (defaults to random
  ID); `occurredAt` accepts `Date` or epoch ms (defaults to now); `account`
  defaults to the webhook source or sole invocation account, and **throws if
  omitted when an invocation uses multiple accounts**.
- **Atomicity & limits**: invalid arguments throw at call time. Emitted events
  are discarded if the handler throws or if an enclosing `ctx.sql.transaction`
  rolls back. A replayed workflow step re-emits the same events with the same
  IDs. Max 250 KiB JSON per payload and 100 events per invocation; send a
  summary + read tool for large records. Treat user-written payload text as
  untrusted data.

## Delivery, subscriptions, and safe changes

- Deliveries are at-least-once and may arrive out of order (subscribers
  deduplicate on `id`). Failed deliveries retry for ~4.5 hours; events are
  retained for 3 days. Each delivery re-verifies app, event, and account access.
- MCP clients can subscribe to `pluginEngine.app_event` (filtered by `app`,
  `event`, and event filters, receiving `{ app, event, data }`) or directly to
  `<app slug>.<event>` (receiving `data`). Connection/OAuth grants scope
  permitted events and accounts.
- Adding an event, filter, or payload field preserves existing subscriptions
  (though emits must supply any new filter). Renaming or removing an event or
  filter breaks active subscriptions on their next refresh (`-32011` / `-32014`,
  silently in ChatGPT): declare a new event name and emit both until subscribers
  migrate.
