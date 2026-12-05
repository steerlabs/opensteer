# Connect a service

Pick the integration helper matching the service, put its provider in
`provider.ts` ([accounts.md](accounts.md)), and add a `health` check
([accounts.md](accounts.md#check-an-account); for MCP use
[`mcpHealth`](#check-an-mcp-account)). Never put credentials in source. Query
`framework.describe` for full helper options and types.

| Interface                   | Helper                                                    |
| --------------------------- | --------------------------------------------------------- |
| Remote MCP server           | `mcpRouter` from `apps/mcp`                               |
| OpenAPI or Swagger document | `liveOpenapiRouter` from `apps/openapi`                   |
| GraphQL endpoint            | `graphqlRouter` from `apps/graphql`                       |
| Anything else               | Queries and mutations with `fetch` ([tools.md](tools.md)) |

Apps cannot spawn local processes, so stdio-only MCP servers require an HTTP
endpoint first. Subpath helpers are tree-shaken separately; peer dependencies
must appear in `package.json` `dependencies` (a missing peer fails deploy and
names the package).

## OAuth apps the user registers

Before telling a user to register an OAuth app, call `accounts.oauthSetup` with
the provider ID and method name (Cloud and self-host):

- `mode: "automatic"` means PluginEngine supplies a client (`firstParty: { label }`
  for a host first-party client, or client ID metadata / dynamic registration).
- `mode: "client-required"` means the user creates an OAuth app and enters its
  client ID and secret on the connect page (public PKCE clients with
  `tokenEndpointAuthMethod: "none"` have no secret). Never ask for a client ID
  or secret in chat.
- Client resolution order: saved user client → host first-party client (requires
  exact authorization/token URL match and allowed scopes) → client ID metadata
  document → dynamic registration (`registration_endpoint`). If dynamic
  registration fails at sign-in, the page falls back to the manual client form.
  Client-credentials methods always take the user's client
  ([accounts.md](accounts.md#oauth-sign-in)).
- `redirectUri` is returned by `appAccounts.userConnect`, `appAccounts.appConnect`,
  and `accounts.connection` (local server uses `/api/oauth/callback` on its own
  origin).

## Approvals for imported tools

Protocol routers attach no approvals by default. Wrap them with `withApprovals`
from `apps` (inside the `accountRouter` callback when using accounts so per-account
hints survive). Returning `undefined` preserves a tool's own approval.

```ts
import { toolAnnotations, withApprovals } from "apps";
import { mcpRouter } from "apps/mcp";
import { liveOpenapiRouter, type OpenapiSourceOptions } from "apps/openapi";
import { always } from "apps/operations/approval";

export const withOpenapiApprovals = (options: OpenapiSourceOptions) =>
  withApprovals(liveOpenapiRouter(options), (tool) =>
    tool.kind === "mutation" ? always() : undefined,
  );

export const withMcpApprovals = async (url: string, signal: AbortSignal) =>
  withApprovals(await mcpRouter({ url, signal }), (tool) =>
    toolAnnotations(tool)?.destructiveHint === true ? always() : undefined,
  );
```

- For stricter MCP gating (including tools with no hints), gate whenever
  `toolAnnotations(tool)?.readOnlyHint !== true`.
- Passing `kinds` as `mcpRouter`'s second argument (e.g.
  `{ get_context: "query", run_script: "mutation" }`) overrides the server's
  `readOnlyHint` for both approval callbacks and retry advice. Only classify a
  tool `"query"` after verifying it is read-only.

## Remote MCP tools

Import `mcpRouter` from `apps/mcp` and add `@modelcontextprotocol/sdk` (`1.32.1`)
to `package.json` `dependencies`.

```ts
import { defineApp } from "apps";
import { mcpRouter } from "apps/mcp";

export default defineApp({}, async ({ signal }) => ({
  tools: await mcpRouter({ url: "https://mcp.deepwiki.com/mcp", signal }),
}));
```

- **Accounts**: for per-member accounts, declare
  `user: { accounts: { service: provider.many() } }` and wrap with
  `accountRouter(ctx.user?.accounts.service ?? [], (account) => mcpRouter({ ... }), { signal })`
  (tools take `{ accountId, input }`; `ctx.user` is `undefined` during
  background runs). For one shared team account, declare
  `app: { accounts: { service: provider } }` and pass `ctx.app.accounts.service`
  directly (tools keep upstream input). Headers are accepted only alongside the
  `account` they belong to. Never cache an authenticated catalog globally across
  accounts.
- **Quick-add diagnostics**: a 401 Bearer challenge without OAuth metadata
  indicates an API key; a 403 HTML page usually indicates a firewall blocking
  discovery rather than missing auth.
- **Transport & results**: supports Streamable HTTP and legacy SSE; every
  discovery or call opens and closes its own connection (no session state
  persists across calls). Results keep `content`, `structuredContent`,
  `isError`, and `_meta` (dropping redundant JSON text blocks that duplicate
  `structuredContent`), validated against the server's output schema. Remote
  `isError: true` returns as a result rather than throwing; transport errors
  reject. Calls are never auto-retried; server-claimed `readOnlyHint: true`
  still produces non-retryable failure advice unless confirmed in `kinds`.
- **Interactions & limits**: upstream form elicitation and approval metadata
  pass through automatically when tool context is preserved (never auto-select a
  persistence grant on the user's behalf; discovery cannot prompt; input waits
  pause the host timeout but not the server's). Remote prompts, resources,
  sampling, and URL-mode elicitation are not exposed.
- **Caching**: pass `cache: ctx.cache`. Catalogs cache per account scope keyed
  only by URL (never headers), defaulting to 5 min fresh + 5 min stale.
  `notifications/tools/list_changed` invalidates the cache, but there is no idle
  background connection. Set `revalidate: true` only at explicit refresh
  boundaries; failed refreshes retain the previous catalog.
- **Multiple servers**: mount each `mcpRouter` under a key in `router({ ... })`
  so an unreachable server fails in isolation without hiding other servers.

### Check an MCP account

Use `mcpHealth` from `apps/mcp` rather than calling the vendor's REST/GraphQL
API (MCP OAuth tokens often work only on the MCP server) or importing
`@modelcontextprotocol/sdk` directly:

```ts
import { defineProvider, oauth2 } from "apps";
import { mcpHealth } from "apps/mcp";

export const url = "https://mcp.example.com/mcp";
export const headers = (account: { fields: { access_token: string } }) => ({
  Authorization: "Bearer " + account.fields.access_token,
});

export const provider = defineProvider({
  name: "Example",
  hosts: ["mcp.example.com"],
  auth: { oauth: oauth2({ discover: url }) },
  health: (check) => mcpHealth(check, { url, headers: headers(check.account) }),
});
```

`mcpHealth` shares the check `signal` and `deadline` (`timeoutMs` can only
shorten it). It connects and lists the first page of tools **with** headers
(classifying 401/403 token refusal, `insufficient_scope`, and 429/5xx), then
repeats **without** headers to prove the server rejects unauthenticated calls
(401/403). If the server answers without credentials, or the unauthenticated
probe fails/times out, the account is reported as unverified. Send credentials
only in `headers`, never in `url`.

## OpenAPI APIs

`liveOpenapiRouter` from `apps/openapi` requires no extra peer dependency and
compiles Swagger 2.0 and OpenAPI 3.0/3.1/3.2 lazily with revision caching (query
`framework.describe("apps/openapi.OpenapiSourceOptions")` for every option).
Public definitions up to 40 MB can use `source: { url }` (fetched without
credentials; see [`Private definitions`](#private-definitions)); public APIs
omit `accountRouter` and pass `methods: {}`, `oauth: []`.

Non-obvious behaviors and traps:

- **`methods` vs. `oauth`**: `oauth` fills **only** OpenAPI `oauth2` and OpenID
  Connect schemes. When a definition declares an HTTP `bearer` scheme for an
  OAuth provider, bind `access_token` in `methods` instead (e.g.
  `{ oauth: [{ scheme: "bearerAuth", field: "access_token", part: "value", prefix: "" }] }`)
  and omit that method from `oauth`.
- **`patches` JSON Pointers**: traverse **objects only**—cannot index into
  arrays (replace the whole array at its key). `add` creates or overwrites;
  `remove` and `replace` require the key to exist.
- **Tool naming & collisions**: grouped by first tag (else first path segment),
  both camelCased (`Team Members` + `list_team_members` →
  `teamMembers.listTeamMembers`; fixed path queries/fragments excluded from the
  name). Collisions disambiguate in order: path version segment → differing path
  segments → full path → HTTP method → stable hash. `kinds` is keyed by the
  original `operationId`. To inspect `{ tools, skipped }` from a definition
  without a connected account, see `openapiToolNames` in `framework.describe`.
- **Skipped operations**: unsupported operations or operations whose security
  alternatives match no declared scheme (`auth_method`) are omitted rather than
  failing the app. Calling a skipped tool reports the reason; if all operations
  are skipped, the router error lists reasons and mismatched origins.
- **Media, binary, and limits**: binary request bodies and multipart binary
  fields take base64 strings; binary responses return `{ base64, contentType }`.
  NDJSON/JSON Lines/`json-seq` return text. Operations returning only SSE are
  omitted. Success responses have a **16 MiB / 30 s** read limit and resolve to
  the body directly (`null` for 204/`HEAD`), never `{ status, body }`. Responses
  are **not** runtime-validated against the declared output schema.
- **Declared errors**: error responses with an exact status, required literal
  `_tag`, and string `message` or schema description (≤4,096 chars, plus
  optional `recovery: { action, instructions }`) surface structured JSON in
  `execution.error.response` and in `execute`'s caught `error.message` (other
  failures are plain diagnostic strings without upstream bodies).

### Custom tools beside generated ones

When an operation is omitted, mis-modeled, or has broken security metadata,
write a custom query/mutation alongside the generated router using the same
account (hide a replaced generated tool with `patches`):

```ts
import {
  accountRouter,
  decodeJson,
  defineApp,
  defineProvider,
  mutation,
  object,
  router,
  secrets,
  string,
} from "apps";
import { liveOpenapiRouter, type OpenapiToolNamesOptions } from "apps/openapi";

const service = defineProvider({
  name: "Example",
  hosts: ["api.example.com"],
  auth: { apiKey: secrets({ label: "API key", fields: object({ token: string() }) }) },
});
const options = {
  source: { url: "https://api.example.com/openapi.json" },
  allowedOrigin: "https://api.example.com",
  securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
  methods: { apiKey: [{ scheme: "bearerAuth", field: "token", part: "value", prefix: "" }] },
  oauth: [],
} satisfies OpenapiToolNamesOptions;

export default defineApp({ user: { accounts: { service: service.many() } } }, async (ctx) => {
  const accounts = ctx.user?.accounts.service ?? [];
  return {
    tools: router({
      api: await accountRouter(
        accounts,
        (account) =>
          liveOpenapiRouter({
            ...options,
            cache: ctx.cache,
            fetch: ctx.fetch,
            signal: ctx.signal,
            account,
          }),
        { signal: ctx.signal },
      ),
      custom: await accountRouter(
        accounts,
        (account) =>
          router({
            uploadFile: mutation(
              { description: "Upload a file", input: object({ name: string(), base64: string() }) },
              async ({ fetch }, input) =>
                decodeJson(
                  await fetch("https://api.example.com/v1/files", {
                    method: "POST",
                    headers: { Authorization: `Bearer ${account.fields.token}` },
                    body: JSON.stringify(input),
                  }),
                  object({ id: string() }),
                ),
            ),
          }),
        { signal: ctx.signal },
      ),
    }),
  };
});
```

Mounting under `api` prefixes generated names (`api.projects.listProjects`).
This pattern also works beside `mcpRouter` and `graphqlRouter`, though an MCP
OAuth token often requires a separate REST provider.

### Private definitions

When fetching the OpenAPI document requires account credentials, load it via
`cache.forAccount(account)` (2 MB max per cache entry; reconnecting starts an
empty scope) with `record(json())` and pass `source: { document }`:

```ts
import {
  decodeJson,
  defineProvider,
  json,
  object,
  record,
  secrets,
  string,
  type AccountOf,
  type AppCache,
} from "apps";
import { liveOpenapiRouter, type OpenapiToolNamesOptions } from "apps/openapi";

const service = defineProvider({
  name: "Example",
  hosts: ["api.example.com"],
  auth: { apiKey: secrets({ label: "API key", fields: object({ token: string() }) }) },
});

export async function loadPrivateRouter(
  options: OpenapiToolNamesOptions,
  ctx: { cache: AppCache; fetch: typeof fetch; signal: AbortSignal },
  account: AccountOf<typeof service>,
) {
  const url = "https://api.example.com/openapi.json";
  const document = await ctx.cache.forAccount(account).get({
    key: ["openapi-definition", url],
    schema: record(json()),
    freshFor: "1 hour",
    load: async ({ fetch, signal }) =>
      decodeJson(
        await fetch(url, { signal, headers: { Authorization: `Bearer ${account.fields.token}` } }),
        record(json()),
      ),
  });
  return liveOpenapiRouter({ ...options, source: { document }, ...ctx, account });
}
```

### Session cookies

For username/password login returning session cookies, declare both as `secrets`
with `hosts`, cache the cookie string per account with a TTL shorter than the
session lifetime, patch top-level `/security` (and any per-operation security)
to `[]`, and pass a custom `fetch` that attaches `cookie` and invalidates the
cache on 401. Use the same login flow in the provider's `health` check.

## GraphQL APIs

Use `graphqlRouter` from `apps/graphql` and add `graphql` (`16.11.0`) to
`package.json` `dependencies`.

```ts
import { defineApp, defineProvider, object, secrets, string } from "apps";
import { graphqlRouter } from "apps/graphql";

const api = defineProvider({
  name: "Acme GraphQL",
  hosts: ["api.example.com"],
  auth: { token: secrets({ label: "Token", fields: object({ token: string() }) }) },
});

export default defineApp({ app: { accounts: { api } } }, async ({ app, cache, signal }) => ({
  tools: await graphqlRouter({
    url: "https://api.example.com/graphql",
    account: app.accounts.api,
    headers: { Authorization: `Bearer ${app.accounts.api.fields.token}` },
    cache,
    signal,
  }),
}));
```

`graphqlRouter` returns a lazy dynamic router: one introspection request builds
per-tool definitions, and calls compile only the selected operation. Caching
follows the same per-account URL-keyed policy as `mcpRouter` (`freshFor`,
`staleFor`, `revalidate: true`, failed refresh retains previous revision),
except GraphQL has no schema-change notification and relies on TTL or explicit
refresh. Cached introspection never caches query or mutation results.
