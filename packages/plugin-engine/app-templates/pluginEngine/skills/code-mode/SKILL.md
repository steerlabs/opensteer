---
name: code-mode
description: Call PluginEngine app tools from execute. Search and signatures, slugs and accounts, unavailable apps, account connections, approvals and resume, limits and errors.
---

# Code mode

`execute` runs one JavaScript program with all reachable app tools exposed as
async functions under `tools.<slug>.<tool>`, letting you chain calls and filter
large results before returning.

## Sandbox environment

The runtime has **no** imports, `fetch`, `process`, filesystem, timers
(`setTimeout`, `setInterval`, `queueMicrotask`), `btoa`, `atob`, `TextEncoder`,
`TextDecoder`, or `globalThis`. Tool calls are the only I/O. Use `await` and
`Promise.all` for concurrent calls (code between awaits runs atomically).
`console.log` output returns in `logs`. Write plain JavaScript—TypeScript syntax
is not portable across hosts.

## Find tools and read signatures

```js
return await tools.search({ query: "send email", namespace: "gmail", limit: 5 });
```

- `tools.search({ query?, namespace?, limit?, offset? })` returns ranked
  `items` (`path`, first description line, one-line `input` type with
  `inputTruncated: true` when clipped), `namespaces` (each app/router once with
  linked account labels), `remaining`, and `next` (input object for the next
  page, or `null`).
- Omitting `namespace` loads every app (slower). Default `limit` is 10, capped
  earlier at ~25 KB of JSON.
- `tools.search.describe({ paths })` accepts up to 20 exact paths and returns
  full `description`, TypeScript `signature` (input + output), `namespaces`, and
  `missing` with closest `matches`.
- Read signatures before calling. Every tool takes one object; API-generated
  tools group parameters under `path`, `query`, and `body`.

## Slugs, accounts, and unavailable apps

- Calls run with the user's linked accounts (or app accounts). Passing
  `$accounts` fails with `AccountChoiceUnsupported`; a missing plain requirement
  fails with `AccountRequired`.
- Each `execute` discovers apps lazily on first access. After deploying,
  reconfiguring, or connecting an account, start a **new** `execute` to see the
  change.
- Every result lists `unavailableApps` with `reason` (other apps keep working;
  unlinked apps appear only when targeted):
  - `AppAccountRequired`: connect an account, then start a new `execute`.
  - `AppDiscoveryTimedOut`: discovery waits ~10 s then stops after 5 s without
    progress while continuing in the background; retry in a new `execute` after
    a few seconds.
  - Other reasons are JSON with `code`, `message`, and optional `recovery.instructions`.

## Connect accounts

Never ask for secrets in chat, put credentials in tool arguments/source, or
search user files for tokens. Issue a secure browser link through the
`pluginEngine` app (always pass `body: {}`, or `body: { account }` to rotate an
existing account):

- **Local**: `appAccounts.userConnect` (or `appAccounts.appConnect` for app
  scope), then check via `accountConnections.get`.
- **Hosted (Cloud and self-host)**: call `context.get({})` first for
  `path.organization`; connect via `appAccounts.userConnect` / `appConnect`, and
  check via `accounts.connection` (returns `url`, `redirectUri`, and
  `state.status`). For OAuth, `accounts.oauthSetup` reports requested scopes and
  the RFC 8707 resource indicator.

Give the user the returned `url`. Never poll inside one `execute`—check status
in a new `execute` after they finish, then start another to call the app's tools.

## Approvals and input

Paused programs return `status: "approval-required"` or `"input-required"` with
`requestId` and `elicitation`:

- **Automatic mode**: tool approvals are auto-approved; only `input-required`
  pauses (answered like model mode).
- **Model mode**: show the request to the user and call
  `resume({ requestId, response: { action: "accept", content } })` (empty `{}`
  for approval confirmation; user fields for `input-required`), or
  `action: "decline"` / `"cancel"`. Never approve on the user's behalf.
- **Browser mode**: show `approvalUrl` to the user, then call
  `resume({ requestId })` with no `response`.
- **Native mode**: the MCP client prompts directly; `resume` is not exposed.

`resume` continues the same program; never rerun the program's source to
continue (earlier calls may already have taken effect). `busy` means another
`resume` is advancing the program.

- `status: "unavailable"` reasons: `answered` (another `resume` claimed it—do
  not resume again), `expired` (15-minute limit), `ended` (cancelled/timed out),
  `not-found` (other grant, forgotten, or server restarted; in model mode a new
  session on the same grant can still answer).
- `response.code: "ApprovalUnavailable"` means the saved call did not resume
  (e.g. app/accounts changed, already claimed, or storage error). Because code
  can run before an approval pause, inspect current state before retrying.

## Limits

Defaults (source limit is fixed; hosts may adjust others):

- **Program source**: 65,536 chars (including app source as data; with a shell
  in Opensteer, deploy large apps via `opensteer_plugin_install` with
  `source: "folder"`).
- **Tool calls**: 100 per execution.
- **Time**: 5 minutes per execution including discovery (excluding user wait;
  MCP clients often time out sooner, around 60 s—split long work).
- **Output / payloads**: no protocol truncation, but one value crossing between
  an app and PluginEngine is capped at 32 MiB and Cloud sessions have 128 MB
  memory. Return only the fields needed.

## Results and errors

- `execution.ok` indicates completion (`execution.value` on success;
  `execution.error` with `kind`, `message`, and PluginEngine `response` carrying
  `code`, `status`, `message`, `recovery`, `retryable`). `toolCalls` lists calls
  and outcomes in order.
- Error kinds: `ParseError`/`UnsupportedSyntax` (check `location`),
  `UnknownTool` (check `unavailableApps`/`suggestions` or start new `execute`),
  `InvalidToolInput`/`InputInvalid`, `ToolFailure` (follow `recovery`),
  `ToolCallLimitExceeded`/`TimeoutExceeded`, and `status: "capacity-exceeded"`
  (wait briefly and retry).
- Remote MCP tools returning `isError: true` do **not** throw, though their
  outcome is `failure`—check `isError` before using the result.
- Outcome `success` means no error was reported, not that business state changed;
  `failure` and `interrupted` calls may still have had side effects (never
  rolled back; do not auto-retry uncertain writes). Never rerun a whole program
  to retry one failed call. Inside `catch`, a tool error's `message` is the JSON
  `response` string.

## Media and files (no raw base64)

MCP blocks anywhere in the return value (standard or URL-safe base64) are
delivered as native content blocks instead of raw base64 text (deduplicated if
repeated, replaced in JSON with `contentIndex`):

- `{ type: "image", mimeType, data }` and `{ type: "audio", mimeType, data }`
- `{ type: "resource", resource: { uri, mimeType, blob } }` (files such as PDFs)

Inside the program the block is intact so bytes can be forwarded to another
tool. When a tool returns raw base64 under another shape, wrap it as an image or
resource block (with filename at the end of `uri`) before returning—never
return, decode, or describe base64 as text:

```js
const file = await tools.example.download({ id });
return {
  type: "resource",
  resource: { uri: "file:///report.pdf", mimeType: "application/pdf", blob: file.base64 },
};
```
