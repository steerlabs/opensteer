## Webhook subscriptions

Return a `webhooks` catalog from `defineApp`, defining `account`, `config`,
`state`, `handle`, and either async `register`/`unregister` or manual `setup`
(query `framework.describe("apps.Webhook")`). The host supplies a stable
`subscriptionId`, `callbackUrl`, signing `secret`, and the source `account`.

- **Scope**: `account: { user: "<req>" }` registers per member link (context has
  `ctx.user.accounts` and `ctx.app.accounts`); `account: { app: "<req>" }`
  registers for the app's shared account without a caller (only
  `ctx.app.accounts`). Inline definitions in `defineApp` cannot infer scope from
  `account`—annotate with `satisfies Webhook<WebhookContext<typeof requirements, "app">, ...>`:

```ts
import {
  defineApp,
  defineProvider,
  object,
  router,
  secrets,
  string,
  type Webhook,
  type WebhookContext,
} from "apps";

const datadog = defineProvider({
  name: "Datadog",
  auth: { key: secrets({ label: "API key", fields: object({ key: string() }) }) },
});
const requirements = { app: { accounts: { datadog } } };
const empty = object({});

const alerts = {
  account: { app: "datadog" },
  config: empty,
  state: empty,
  register: async () => ({}),
  unregister: async () => {},
  handle: async () => new Response(null, { status: 204 }),
} satisfies Webhook<WebhookContext<typeof requirements, "app">, typeof empty, typeof empty>;

export default defineApp(requirements, { tools: router({}), webhooks: { alerts } });
```

- **Shared account precedence**: one account has at most one webhook source per
  app. If linked in both `app` and `user` scopes, it serves only `app` webhooks
  until the last `app` link is removed.

## Handler constraints

- Context exposes writable `ctx.sql` (if `migrations/` exists) and excludes
  `elicit` at both type and runtime level.
- Handlers do not run inside a SQL transaction, allowing `register` to wait for
  a provider verification callback into `handle`.
- Make `register` and `unregister` idempotent. Verify provider signatures over
  raw request bytes before parsing or acting. `state` may be `null` during
  provider validation or cleanup after a lost registration response.
- Each callback has a **45-second timeout**, and many providers resend after
  ~5 s: verify, store or start a workflow (`ctx.workflows.start`,
  [workflows.md](workflows.md)), and respond quickly. PluginEngine does not
  deduplicate or replay deliveries.
- Subscriptions pin their original version and account IDs (recreate to upgrade)
  and must be removed before deleting the app or its accounts. Local providers
  need a publicly reachable callback origin.

## Management and manual setup

- Discover webhook management operations via `tools.search`. Create user
  subscriptions with a stable `key`, `name`, `config`, and explicit
  `sourceAccount` for `.many()` requirements; use `reconcile` to retry failed
  registration/cleanup. `app` webhooks are created automatically when linking
  the account (`webhooks.create` refuses them with `reason: "input"`; find them
  with `webhooks.list`).
- For providers without a registration API, replace `register`/`unregister` with
  `setup: { instructions, signingSecret: "plugin-engine" | "provider" }` (host
  generates the secret vs. operator pastes the provider's secret on the secure
  setup page). Keeping `signingSecret` and the set of `state` fields unchanged
  (field order does not matter) preserves the subscription, callback URL, and
  secret across versions; changing either requires re-setup at the provider.
- On `setup-required`, generate the secure setup link (`webhookLinks.link`
  locally, or hosted `setupLink`) and give the URL to the user—never ask for
  signing secrets in chat or pass them in tool arguments. Manual removal enters
  `disabled` until confirmed with `webhooks.confirmRemoval`.
