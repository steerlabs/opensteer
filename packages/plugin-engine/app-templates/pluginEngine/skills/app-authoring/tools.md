## Operations and schemas

Query `framework.describe` for `apps.defineApp`, `apps.query`, `apps.mutation`,
`apps.router`, `apps.decodeJson`, and `Schema` helpers (`object`, `string`,
`number`, `boolean`, `array`, `record`, `json`, `literal`, `Infer`).

```ts
import { defineApp, object, query, router, string } from "apps";

const Greet = object({ name: string().default("world") });

export default defineApp(
  {},
  {
    tools: router({
      greet: query(
        { description: "Greet someone by name", input: Greet },
        async (_ctx, { name }) => ({ message: `Hello, ${name}!` }),
      ),
    }),
  },
);
```

- Every `query` and `mutation` in `tools` is exposed as `tools.<app>.<path>`.
  Queries may fetch external APIs, but cannot write app SQL.
- Return values must be JSON-compatible (objects, arrays, strings, finite
  numbers, booleans, `null`). Returning a `Response`, `Date`, stream, class
  instance, `undefined`, or `BigInt` fails.
- `object()` strips undeclared properties. There is no nullable schema helper:
  `string().optional()` rejects `null`, so decode nullable fields with `json()`
  and narrow at runtime.
- **`ctx.opensteer`** (tool, schedule and webhook handlers; workflow steps,
  `step.do` included, where calls are named by the step so a retried attempt
  repeats them): `home.tools.list()` and
  `home.tools.call(name, input, { idempotencyKey? })` call the Home as the
  plugin's own connection; `tools.call(name, input)` runs this app's own tool
  under the current caller and answers `{ status, value }` (a
  `reason` instead when `status` is `refused`, `failed`, `unknown` or
  `pending`); `changed()` tells the app's open pages its data
  changed (coalesced). Failures throw `OpensteerCallFailed` with a `code`;
  `outcome_unknown` means the call may have taken effect, so it is never
  retried for you. A call that needs the person's answer returns `pending`
  with a `requestId` at once; call again later with the same
  `idempotencyKey` to read the outcome.

## App icons

Declare `icons` in the first argument to `defineApp` (shape in
`framework.describe("apps.AppIcon")`). Builds record them statically without
evaluating the app.

- Opensteer draws app icons on a light tile in both color schemes: it displays
  the `light` variant, falling back to an unthemed icon; a `dark`-only icon is
  never shown.
- `src` must be a base64 `data:` URI or `https:` URL for SVG, PNG, WebP, or
  JPEG. At most 8 icons and 32 KiB of JSON total; violations fail at the
  declaration build stage.
- An `https:` icon is fetched once without redirects (max 32 KiB) and cached by
  URL—changed artwork requires a new URL. Icons are not part of a published
  listing.

## Routers and router skills

Nest `router({ ... }, options)` to group tools (`health`, `issues.list`,
`issues.close`); see `framework.describe("apps.RouterOptions")`.

- Keys must start with a letter or `_` and contain no dots; `__proto__`,
  `constructor`, and `prototype` are reserved. Mount each mutation at one path.
- A tool named `health` is an ordinary query; account verification uses the
  provider's `health` callback ([accounts.md](accounts.md#check-an-account)).
- Mounting a protocol router under a key isolates failures: an unreachable
  source is reported alone while other routers still load. `router(source, options)`
  overrides a source's metadata; an app with one source can pass it directly as
  `tools`.
- External router modules can be typed with
  `router<QueryContext<typeof requirements>, MutationContext<typeof requirements>>(...)`.
- Router `instructions` become skills read via MCP `skills`: `tools` for the
  root router and `tools-<path>` for nested routers (paths with capitals, `_`,
  `-`, or >64 chars get a slug plus a 10-digit hash, shown in the router's
  catalog entry). A packaged or dynamic skill with the same name replaces the
  router's instructions. A failing router source contributes no skill without
  failing the `skills` read.

## Ship instructions with your app

Apps can ship static skills (`skills` array), packaged folders (`folderSkills`),
and remote skills (`dynamicSkills` with `githubSkills` / `wellKnownSkills` from
`apps/skills`; query `framework.describe` for exact options). An app may ship
only skills (`defineApp({}, {})` with packaged skills and no `tools`).

```ts
import { defineApp, dynamicSkills } from "apps";
import { githubSkills } from "apps/skills";

export default defineApp({}, async (ctx) => ({
  dynamicSkills: dynamicSkills({
    list: () =>
      githubSkills({
        repo: "planetscale/database-skills",
        path: "skills",
        fetch: ctx.fetch,
        signal: ctx.signal,
        cache: ctx.cache,
      }),
  }),
}));
```

- **Packaged default**: omitting `skills` loads `skills/<name>/SKILL.md` and
  sibling text files; an explicit `skills` replaces it (`skills: []` disables
  it). `dynamicSkills` merges with static skills; duplicate names fail the read.
- **Bundled files (`ctx.files`)**: holds this version's text files outside `ui/`
  on every runtime (never host filesystem), bundled into the Worker (counts
  toward the 16 MiB source limit in [deploy.md](deploy.md)) and loaded once at
  Worker start. `folderSkills` parses only selected subdirectories and ignores
  loose files beside them.
- **Validation limits**: skill names match their directory (≤64 chars),
  descriptions ≤1,024 chars, compatibility ≤500 chars. Remote loaders refuse
  redirects and cap reads at 1,000 files, 2 MB per response, and 20 MB total.
- **Remote caching & private repos**: with `cache: ctx.cache`, catalogs older
  than `freshFor` (default 5 minutes) are revalidated with one check (5 s
  timeout; failure fails the read). In `wellKnownSkills`, each index entry needs
  a `version` that changes with its files or every check reloads them. Private
  GitHub repos need both `account` and `token` (with `hosts: ["github.com", "raw.githubusercontent.com"]`
  so the catalog caches in that account's scope); without a token, a private
  repo reads as missing.
- **Evaluation & trust**: reading skills evaluates the app factory and requires
  linked accounts for every requirement (use an account-free app for pre-setup
  docs). Skill files (including scripts) are returned as text only—never
  executed—and never grant permissions or bypass approvals. Never put secrets in
  skills.

## Approvals and user input

Attach `approval` in `query`/`mutation` options (`always()`, `never()`, or a
custom `Approval<Input>` from `apps/operations/approval`), to a single shared
operation via `withApproval`, or across an imported router via `withApprovals`
([integrations.md](integrations.md#approvals-for-imported-tools)).

- Omitted `approval` permits execution. Only the invoked tool's callback runs,
  after input validation; invalid decisions or thrown errors block execution.
  Discovery never evaluates approval callbacks. There is no app-level policy.
- Running tools can request structured form input via `await ctx.elicit({ mode: "form", message, requestedSchema })`
  (returns `{ action, content? }`; accepted content is validated against the
  schema; handle `decline`/`cancel` in tool code). `ctx.elicit` is unavailable
  during factory evaluation/discovery and after the invocation closes. An
  earlier tool approval never auto-answers `ctx.elicit`. URL-mode elicitation is
  unsupported.
- See the `code-mode` skill for how callers handle `approval-required`,
  `input-required`, and `resume` across `automatic`, `model`, `browser`, and
  `native` modes.

## Cache and lazy operation sources

Query `framework.describe("AppCache")` for `get`, `revalidate`, `read`,
`readMany`, `write`, `invalidate`, and `forAccount`.

- Put every result dependency in `key`; use `ctx.cache.forAccount(account)` for
  private data (also scoped to credential generation). Errors are not cached.
  `invalidate(key)` fences in-flight loaders.
- Inside `load`, use the loader's own `fetch`, `signal`, and `cache` so
  background stale refreshes finish after the triggering request ends.
- Maximum retention is 7 days (longer `freshFor + staleFor` or `write` TTL is
  trimmed, taking `staleFor` first). `load` times out after 90 s; concurrent
  callers wait up to 10 s for an in-flight load, then load independently without
  storing. Exceeding size/count limits throws `CacheError` (`code: "capacity"`):

| Limit                     | Value                                 |
| ------------------------- | ------------------------------------- |
| Key (canonical JSON)      | 8,192 bytes                           |
| Value (JSON)              | 2,000,000 bytes                       |
| One `readMany` or `write` | 128 entries and 8,000,000 bytes       |
| Whole app cache           | 100,000 entries and 128,000,000 bytes |

Use `dynamicRouter({ list, resolve, meta? })` for large or remote tool catalogs.
`accountRouter` preserves lazy resolution so a call resolves only its target
tool without running `list`. Callers can invoke only names returned by `list`
(other names fail with `UnknownTool` before reaching `resolve`); input
validation and approvals still run per call. Mark read-only tools with
`readOnly: true`; others default to mutations.

```ts
import { defineApp, dynamicRouter, object, query } from "apps";

export default defineApp(
  {},
  {
    tools: dynamicRouter({
      list: async () => [
        {
          name: "ping",
          description: "Return pong",
          inputSchema: { type: "object", properties: {} },
          readOnly: true,
        },
      ],
      resolve: async (name) =>
        name === "ping" ? query({ input: object({}) }, async () => "pong") : undefined,
    }),
  },
);
```
