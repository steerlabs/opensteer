## Source and deployment

App source is a complete `{ path, content }` file list (up to 16 MiB total),
including `index.ts` and `package.json`. Discover exact management tool
signatures with `tools.search` and `tools.search.describe`.

- **Create vs. deploy vs. activate**: creating an app saves working source;
  deploying builds and activates a version. Saving source sends the complete file
  list, so omitted files are deleted—use the latest revision as the expected
  revision and check the returned removal list.
- **Activation**: switches to a retained build without rebuilding, keeps app data,
  and never undoes external writes. Activating a version whose `migrations/` do
  not match the app's applied migrations is refused.
- **Active version exclusivity**: only the active version runs. Pending approvals,
  queued workflow runs, and schedule occurrences saved on another version end
  `stale` and must be started again. Start a new `execute` session after deploy
  or activation to see updated tools.
- **Copies**: `apps.copy` creates an independent app with its own Git history,
  empty database, and account links.

App source and codemode `execute` run in different environments: app source runs
in a Worker with package imports and `fetch`, while `execute` has no imports,
`fetch`, filesystem, or process APIs. Over MCP, transform fetched `files` inside
`execute` or pass JSON-serialized file contents—remote execution cannot read local
paths.

## Dependencies and runtime boundaries

`package.json` must declare `"apps": "<version>"` in `dependencies` matching
`framework.release`; a deploy without it fails and names the required version.
Builds always link the host's own `apps` package (never downloaded from npm) and
retain the compiled framework with each built version.

- Package installation disables lifecycle scripts; native dependencies requiring
  build scripts are unsupported.
- Do not depend on the PluginEngine SDK in app code.
- Missing or unsupported packages fail the build without replacing the active
  version.

App code runs in its own Cloudflare `workerd` Worker on every host. It cannot
spawn processes or read host files. Forward `ctx.signal` to `fetch` and
interruptible work; cancellation and execution limits are cooperative, and
completed writes are not rolled back.

Credentials of providers with `hosts` arrive as opaque handles substituted only
on requests to those hosts ([accounts.md](accounts.md#limit-where-credentials-go)).
Accounts using a host-provided OAuth client always arrive as handles regardless
of `plain()`/`raw()` and work only via `account.headers()` to hosts declared by
both the host and the provider ([accounts.md](accounts.md#place-credentials-exactly)).

## Fetch from app code

Because app code runs on `workerd`, `fetch` enforces three `RequestInit` limits
that TypeScript types do not catch:

- `redirect`: `"follow"` or `"manual"` only. To reject redirects, use `"manual"`
  and treat 3xx responses as errors.
- `cache`: `"no-store"`, `"no-cache"`, or omitted.
- `integrity`: empty or omitted.

`ctx.fetch` rejects unsupported options with `FetchOptionUnsupported`. Requests
without a `User-Agent` header automatically send `User-Agent: PluginEngine` (an
explicit `User-Agent` is sent unchanged).

Public hosts require no allowlist—a 403 or 404 from one comes from that service.
PluginEngine refuses requests:

- to private, loopback, or internal addresses named in the URL (unless the host
  explicitly enables private fetch), or
- carrying a credential handle to a host the provider does not allow.

Refused requests reject `ctx.fetch` with `NetworkRefused` (naming host and rule
in `refusal.reason` and `message`), and return HTTP `421` to global `fetch` with
details in JSON body and URI-encoded JSON header `x-plugin-engine-refused`. DNS
resolution of a public hostname to a private IP passes the URL check; network
egress policy enforces that layer.
