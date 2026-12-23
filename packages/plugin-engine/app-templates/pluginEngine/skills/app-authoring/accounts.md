## Use a provider account

Declare credential shapes with `defineProvider`, `secrets`, and `oauth2` from
`apps` (query `framework.describe` for full options and types). Never put real
tokens in source files, browser code, or tool arguments, or return them from
tools.

- **Scopes**: `user: { accounts: { ... } }` binds each caller's own linked
  accounts (`ctx.user.accounts.<name>`); `app: { accounts: { ... } }` binds
  shared accounts linked by editors for every caller and background work
  (`ctx.app.accounts.<name>`). Requirement names are unique across both scopes.
  Contexts with `"app"` scope (e.g. `QueryContext<typeof requirements, "app">`)
  have no `user` ([workflows.md](workflows.md), [webhooks.md](webhooks.md)).
- **Provider ID stability**: the host hashes the entire provider definition
  **except `hosts`, `health`, and setup help** (`name`, labels, `scopes`,
  `plain()`, `raw()`, `request`, etc.). Changing any hashed field creates a new
  provider ID and breaks compatibility with existing accounts, forcing users to
  reconnect.

```ts
import {
  array,
  decodeJson,
  defineApp,
  defineProvider,
  object,
  query,
  router,
  secrets,
  string,
  type QueryContext,
} from "apps";

const vercel = defineProvider({
  name: "Vercel",
  hosts: ["api.vercel.com"],
  auth: {
    apiKey: secrets({
      label: "API token",
      fields: object({ token: string({ minLength: 1 }) }),
    }),
  },
});

const requirements = { user: { accounts: { vercel } } };
const Projects = object({ projects: array(object({ id: string(), name: string() })) });

const listProjects = query(
  { description: "List projects accessible to the caller's Vercel account", input: object({}) },
  async (ctx: QueryContext<typeof requirements>) => {
    const response = await ctx.fetch("https://api.vercel.com/v9/projects?limit=10", {
      headers: { Authorization: `Bearer ${ctx.user.accounts.vercel.fields.token}` },
    });
    return decodeJson(response, Projects);
  },
);

export default defineApp(requirements, { tools: router({ listProjects }) });
```

## Limit where credentials go

Declare `hosts` (`host`, `host:port`, or `*.domain` for one subdomain level) so
app code receives opaque handles instead of secret values:

- Unmarked string fields arrive as handles substituted only on requests to
  declared hosts—in URLs (including URL paths), headers, Basic `Authorization`
  headers (including `btoa(\`${user}:${pass}\`)`), and JSON/form/text bodies
  ≤1 MiB. Multipart, streamed, and >1 MiB bodies are sent unchanged (handles
  stay handles).
- Requests sending a handle to an undeclared host are refused (`NetworkRefused`
  on `ctx.fetch`, HTTP 421 on global `fetch`). Requests carrying handles cannot
  use `TRACE`.
- Values echoed back by a declared host in headers or ≤1 MiB JSON/form/text
  responses are re-masked as handles; other responses arrive raw.
- Mark non-secret fields `plain()` (app reads real value; connect form shows it)
  and secrets app code must inspect (e.g. signing keys) `raw()` (connect form
  warns the app can read it). Do not decode, hash, or sign handles.
- **Adding a host requires reconnecting existing accounts**: each saved account
  retains the `hosts` list it was connected with, so requests to newly added
  hosts fail until the user reconnects.

## Place credentials exactly

Add `request` to a `secrets` or `oauth2` method (requires `hosts`; query
`framework.describe` for `header`, `query`, `t`, `base64`, `bearer`, `basic`) to
restrict handle substitution to exact header or query-parameter templates:

```ts
import {
  base64,
  bearer,
  defineProvider,
  header,
  oauth2,
  object,
  plain,
  secrets,
  string,
  t,
} from "apps";

export const jira = defineProvider({
  name: "Jira",
  hosts: ["*.atlassian.net"],
  auth: {
    token: secrets({
      label: "API token",
      fields: object({ email: plain(string()), token: string() }),
      request: ({ email, token }) =>
        header("authorization", t`Basic ${base64(t`${email}:${token}`)}`),
    }),
    oauth: oauth2({
      discover: "https://auth.atlassian.com",
      scopes: ["read:jira-work"],
      request: ({ access_token }) => bearer(access_token),
    }),
  },
});
```

- A handle placed anywhere outside its declared template (body, path, another
  header, or extra text) fails with `NetworkRefused` (`credential_placement`).
- Placed credentials require HTTPS (`credential_transport`), except loopback
  when private fetch is enabled.
- `request` runs once at provider declaration time. Build composite values with
  the tagged template `t` (untagged template literals throw). Each placement
  must reference at least one secret field and never a `raw()` field.
- Render placements in requests via `account.headers()` and `account.url(...)`
  (hand-written headers also pass if they match the template exactly).
- **Host-provided OAuth clients**: credentials are always handles, `plain()` and
  `raw()` do not apply, `request` is replaced by the host's own header (send
  `account.headers()`), and tokens go only to hosts declared by **both** the
  host and the provider (a provider without `hosts` sends them nowhere).

## Check an account

Give providers a read-only `health` callback (query `framework.describe` for
`apps.AccountCheckContext` and `apps.AccountInfo`) so connect forms validate
credentials and show the connected identity before saving. Editing `health` does
not change the provider ID. For MCP servers, use `mcpHealth`
([integrations.md](integrations.md#check-an-mcp-account)).

```ts
import { ProviderError, decodeJson, defineProvider, json, object, secrets, string } from "apps";

export const vercel = defineProvider({
  name: "Vercel",
  hosts: ["api.vercel.com"],
  auth: {
    apiKey: secrets({
      label: "API token",
      fields: object({ token: string({ minLength: 1 }) }),
    }),
  },
  async health({ account, fetch, signal }) {
    const response = await fetch("https://api.vercel.com/v2/user", {
      signal,
      headers: { Authorization: `Bearer ${account.fields.token}` },
    });
    // Vercel returns 403 + invalidToken for bad tokens rather than 401.
    if (response.status === 403) {
      const body = (await response.json()) as { error?: { invalidToken?: boolean } };
      if (body.error?.invalidToken === true)
        throw new ProviderError({ reason: "unauthorized", status: 403 });
    }
    const { user } = await decodeJson(
      response,
      object({ user: object({ id: string(), name: json() }) }),
    );
    const displayName = typeof user.name === "string" && user.name !== "" ? user.name : undefined;
    return {
      accountInfo: { externalId: user.id, ...(displayName ? { displayName } : {}) },
    };
  },
});
```

- `decodeJson` auto-classifies HTTP 401 (`credentials_rejected`) and 429/5xx
  (`upstream_unavailable`). For other statuses, throw
  `new ProviderError({ reason, status })` (no message field):
  - `unauthorized` → `credentials_rejected` (use when bad tokens return non-401)
  - `forbidden` → `forbidden` (requires explicit missing-permission evidence,
    such as `insufficient_scope`; never for a bare 403)
  - `rate_limited` / `unavailable` → `upstream_unavailable` (retryable in tool calls)
  - `rejected` → `check_failed` (opaque refusal such as bare 403)
- Throwing an ordinary `Error(msg)` shows `msg` in the connect form without
  marking credentials rejected; never copy raw response bodies, URLs, or secrets
  into `msg`.
- `accountInfo` fields must each be a non-empty string ≤255 chars, with http(s)
  URLs; invalid values fail the check. Nullable upstream fields must be decoded
  with `json()` and narrowed (never `string().optional()`).
- `deadline` is epoch ms when the host stops waiting (15 s total); abort internal
  waits before it if you need to surface a reason.

## Tell users where to get credentials

Connect forms render field `title` (plain text label) and `description`
(Markdown, ≤1,000 chars), plus `secrets.guide` and `oauth2.clientGuide`
(Markdown, ≤4,000 chars). Common template-literal indentation is stripped; use
`~~~` code fences inside template literals.

- Build fails at `declaration` stage if any link is not an absolute `https:` URL
  (bare `www.example.com` counts as `http:`), or if text contains raw HTML or
  images, or exceeds length limits.
- Setup help belongs to the app version, not the provider ID, so edits never
  disconnect accounts.

## OAuth sign-in

Prefer `discover` (issuer or MCP URL) over explicit endpoints; the issuer is
typically the sign-in host (e.g. `accounts.google.com`), not the token host.
Check `<issuer>/.well-known/oauth-authorization-server` or `openid-configuration`.
For nonstandard metadata paths, keep `discover` and set
`authorizationServerMetadataUrl` (still enforces issuer match; no redirects or
fallback). Query `framework.describe("apps.oauth2")` for all fields.

```ts
import { defineProvider, oauth2 } from "apps";

export const searchConsole = defineProvider({
  name: "Google Search Console",
  hosts: ["www.googleapis.com"],
  auth: {
    oauth: oauth2({
      discover: "https://accounts.google.com",
      scopes: ["https://www.googleapis.com/auth/webmasters"],
      authorizationParams: { access_type: "offline", prompt: "consent" },
    }),
  },
});
```

- **MCP scope precedence**: explicit `scopes` > Bearer challenge scope >
  protected-resource `scopes_supported`. Authorization-server `scopes_supported`
  are never requested wholesale. `offline_access` is auto-added when advertised
  and `scopes` is omitted.
- **RFC 8707 resource indicators**: sent on authorization, token exchange, and
  renewal (`resource` if declared, else protected-resource metadata value).
  `accounts.oauthSetup` reports `resource: { value, source }`:
  - On `resource_rejected` or rejected tokens, declare the service's documented
    `resource` or `resource: null` to omit it.
  - `source: "operator"` means the host's OAuth client pins `resource` (provider
    `resource` does not apply).
  - `source: "inferred_scope_audience"` means PluginEngine omitted `resource`
    because metadata matched Microsoft identity platform v2.0 (which derives
    audience from scopes); declare `resource` explicitly if sign-in fails.
- **Microsoft Entra ID quirks**: multi-tenant `common` and `organizations`
  publish `https://login.microsoftonline.com/{tenantid}/v2.0`, which discovery
  accepts. The `consumers` endpoint publishes a mismatched issuer and fails
  discovery—declare its explicit `authorizationUrl`, `tokenUrl`, and `issuer`.
- **Reserved `authorizationParams`**: `response_type`, `client_id`,
  `redirect_uri`, `state`, `scope`, `code_challenge`, `code_challenge_method`,
  `nonce`, `resource`, `request`, and `request_uri` are rejected. A declared
  `authorizationUrl` may contain query params, but duplicating a param in
  `authorizationParams` or setting a protocol param in the URL fails build.
- **Explicit endpoints**: set `tokenEndpointAuthMethod` (`client_secret_basic`,
  `client_secret_post`, or `none` for public PKCE) and `issuer` (without it,
  `iss` checks are skipped); do not blindly copy OpenAPI `oauth2` schemes. Add
  `revocationUrl` (RFC 7009) only on non-discovered methods (`discover` uses
  advertised `revocation_endpoint` and rejects `revocationUrl`), and never for
  Google: its revocation also ends the person's other grants to the project.
- **Nonstandard provider options**: `scopeSeparator: ","` (Linear),
  `tokenRequestFormat: "json"` (Atlassian, ClickUp, Notion),
  `tokenResponse: { path: "authed_user" }` (Slack; comma scopes normalized to
  spaces). Connected accounts keep their sign-in settings—reconnect after
  changing them.
- **Renewal & errors**: `expires_in: 0` is treated as omitted.
  `OAuthReconnectRequired` means the token endpoint refused renewal (e.g.
  `invalid_grant`) or a renewed ID token changed user—reconnect the account.
  `OAuthRenewalFailed` is retryable (outage/unusable response)—keep the saved
  sign-in and retry later.
- **Client credentials**: `grant: "client_credentials"` with `tokenUrl` (or
  `discover`), `scopes`, and `tokenEndpointAuthMethod` (`client_secret_basic`,
  `client_secret_post`, or `client_secret_basic_raw` without form encoding). No
  browser redirect or refresh token; exchanges again on expiry.

### Connecting and managing accounts

Use the `code-mode` skill for the full connect flow (`appAccounts.userConnect` /
`appAccounts.appConnect`, local `accountConnections.get` vs. hosted
`accounts.connection`). Key behavioral facts:

- Never ask users for secrets in chat or inspect their files for tokens.
- Connect tools always require `body` (pass `body: {}`, or `body: { account }`
  to rotate an existing account's credentials while preserving its ID and links).
  Links expire after 30 minutes; never busy-poll inside `execute`.
- Completion saves and links atomically. Errors: `AccountConnectionRefused`
  (caller lost edit rights for an app requirement),
  `AccountConnectionTargetChanged` (requirement or provider changed mid-flow—request
  a new link), `RequirementMismatch` (wrong scope/provider), `AccountLinkedToApp`
  (cannot delete an account while linked as an `app` account).
- Local `accounts.list` requires `owner: "local"` (metadata only, not access
  control). Discover `appAccounts.user.*` and `appAccounts.app.*` (`list`,
  `get`, `link`, `unlink`, `connect`) with `tools.search`.

## Multiple accounts and factory evaluation

- Calls never select accounts: passing `$accounts` fails with
  `AccountChoiceUnsupported`; a missing plain requirement fails with
  `AccountRequired` and exposes no tools. Optional single-account requirements
  do not exist. Linking a second account to a plain requirement replaces the
  first (keeping the old account saved).
- For multiple accounts side by side, declare `provider.many()` (under `user` or
  `app`)—app code receives an array (empty if none linked)—or use `apps.copy`
  for separate installations.
- An async `defineApp` factory runs fresh on every inspection and call, and also
  runs **without a caller** for background work (such as app schedules), where
  `ctx.user` is `undefined`: write `ctx.user?.accounts.service ?? []` or return
  no tools when unauthenticated. Never mutate state or register webhooks inside
  the factory.
