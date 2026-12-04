# Connecting an Agent to Opensteer

This guide explains how to connect an AI agent to a person's Opensteer Home over the Model Context Protocol (MCP), act inside what the person shared, and handle approval, refusal, and stop cleanly.

A Home runs on the person's own Mac, on a Linux server, or on an Opensteer Cloud Computer, holding their browser profiles, apps, phones, plugins, and tasks. A connected agent signs in over OAuth (or with a person-created access token), receives a grant and safety mode, and can be watched or stopped at any time from the person's phone.

---

## 1. Connecting

A Home serves MCP for connected agents over Streamable HTTP at:

```text
<home-origin>/mcp
```

(`/internal/v1/mcp` remains accepted as a legacy alias.)

For a Mac Home on loopback, `<home-origin>` is `http://127.0.0.1:<port>` (or `http://localhost:<port>`). For a remote Home or an Opensteer Cloud Computer, `<home-origin>` is its `https://` origin.

### Discovery and OAuth

Send an unauthenticated `POST` to `<home-origin>/mcp`. The Home replies with HTTP `401` and:

```http
WWW-Authenticate: Bearer resource_metadata="<home-origin>/.well-known/oauth-protected-resource/mcp"
```

Metadata endpoints (served with `Cache-Control: no-store` and `Access-Control-Allow-Origin: *`):

- **Protected-resource metadata:** `GET /.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`; `/internal/v1/mcp` also has its matching metadata path) — returns `resource` (`<home-origin>/mcp`), `authorization_servers` (`["<home-origin>/oauth/mcp"]`), `bearer_methods_supported` (`["header"]`), and `scopes_supported` (`["opensteer", "offline_access"]`).
- **Authorization-server metadata:** `GET /.well-known/oauth-authorization-server/oauth/mcp` (and `/.well-known/oauth-authorization-server`) — `issuer` `<home-origin>/oauth/mcp`, endpoints `/authorize`, `/token`, `/register`, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code", "refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `scopes_supported: ["opensteer", "offline_access"]`, `authorization_response_iss_parameter_supported: true`.

#### Registration (`POST <home-origin>/oauth/mcp/register`)

JSON body up to 16 KiB:

- `client_name`: 1–100 characters after control characters are stripped (defaults to `"MCP client"`).
- `redirect_uris`: 1–5 callback URLs, each `https://` or loopback `http://` (`localhost`, `127.0.0.1`, `[::1]`) with no `#fragment` and no embedded credentials. Invalid or custom schemes are dropped; if none remain, registration returns `400` (`{"error":"invalid_client_metadata"}`).

Returns `201 Created` with a signed, stateless `client_id` (up to **16 KiB** — do not store it in a short fixed-width column), `token_endpoint_auth_method: "none"` and `grant_types: ["authorization_code", "refresh_token"]`.

#### Authorization (`GET <home-origin>/oauth/mcp/authorize`)

Required query parameters: `response_type=code`, `client_id`, `redirect_uri` (exact match for `https://`; for loopback `http://`, port may differ), `code_challenge` (43-character base64url SHA-256), `code_challenge_method=S256`. Optional: `state` (up to 2,048 chars), `scope` (any well-formed value, or none; every connection is granted `"opensteer offline_access"` and may refresh), `resource` (must equal `<home-origin>/mcp` or `<home-origin>/internal/v1/mcp`, with an optional trailing `/`). Consent requests expire in **10 minutes**.

`/authorize`, `/register` and `/token` are each limited per client address (20, 20 and 60 requests a minute; over it, HTTP `429` with `{"error":"temporarily_unavailable"}`). One client address holds at most **3** waiting sign-ins (a fourth from that address replaces its oldest; a sign-in is never replaced by one from another address, whatever client id it presents) and a Home at most 1,000. The client address is the one the edge saw (`CF-Connecting-IP`) only on the Opensteer account route (Remote access); on the Home's own address it is the connection's own.

**The sign-in belongs to the browser that started it.** Each `/authorize` mints a new random binding (never one the browser already sends) and sets it as an `HttpOnly`, `SameSite=Lax` cookie that lasts 12 minutes, the longest a sign-in can still be finished: on an `https://` origin `__Host-opensteer_mcp_browser` (`Secure`, `Path=/`, no `Domain`), on a loopback `http://` Home `opensteer_mcp_browser` scoped to `/oauth/mcp`. It also generates a random **6-digit code** for the sign-in. Only that browser, by its cookie, can read the sign-in's state and code (`GET /oauth/mcp/status?request=<id>`) or finish it (`GET /oauth/mcp/complete?request=<id>`); a request id alone, from a URL, QR code or deep link, reads exactly like an unknown or expired request and never obtains an authorization code. A later sign-in started in the same browser replaces the binding, so an earlier one still waiting there can no longer be finished from it. The code is shown only on that page and is never returned by the Home's API (the approving device sends it): approving requires it, so the page that started the sign-in sends it itself when the person approves there, and on any other device (their phone, the Mac app) the person types it. Five wrong codes end the sign-in. Denying needs no code.

What this guarantees: a device that cannot see the starting page cannot approve without the person typing the code shown there. It does not stop the person from approving, in their own browser, a sign-in that someone else's link started there: that browser is then the starting browser and the page shows its code. What protects that case is the consent screen: who is asking (verified or self-claimed), where the code goes, and "Only allow this if you started it yourself."

The browser redirects to `/mcp-authorization`. If the person is signed in to Opensteer in that browser, they approve there. Otherwise the page shows the code and "Waiting for you to approve in Opensteer…", offers to open the request in the Opensteer app (or on the phone, by QR code), and waits (`/oauth/mcp/status?request=<id>&wait=1`, held up to 25 seconds, at most 4 waiters per sign-in, 4 per client address and 256 in all). Once the person answers on any device, that page itself opens the completion, which redirects to your `redirect_uri`. The person sees:

1. **Who is asking.** If your `redirect_uri` origin is in Opensteer's signed agent directory (from the Opensteer account service), it shows the verified name and origin. Otherwise it shows your self-claimed `client_name`, your redirect origin (or `"an app on this computer"` for loopback), and `"Only allow this if you started it yourself."`
2. **What it can use.** **Everything Opensteer can do**, or **Choose what it can use**, laid out device by device: each of the person's computers and phones opens to **Everything on this computer** (or phone), then its browser profiles (and a new dedicated profile) and its Guest browser, **All apps** and each app approved there, and its device data and local servers. Below the devices come **Accounts** (each installed plugin, shared at the widest level its owner allows, with Read or Read and write beside it), **Chrome tabs you share**, and **Tasks**. Turning on everything on a device, or all its apps, stands in for the things under it; what was chosen under it stays chosen for when it is turned off. The same editor is on the connected agent's page in **Settings → Connected agents**, where the person can share more later; when you ask with `ask_person` and hold chosen things, your question offers them **Share something with** your name, which opens that page.
3. **Safety mode** and connection **Name**.
4. **Terms.** The connection stays while it keeps working and ends after **90 days unused**; it can be ended any time in **Settings → Connected agents**.

If the person just chose to connect a given agent in Opensteer (it remembers that for 10 minutes), a sign-in verified by the signed agent directory as that agent is listed as expected, but only while it is the only sign-in for that agent since; it still needs the code. An approved sign-in becomes a connection only once your token exchange finishes it; one never finished within 10 minutes leaves nothing behind.

Approval redirects to `redirect_uri` with `code`, `iss`, and `state`; denial redirects with `error=access_denied`, `iss`, and `state`. Codes expire in **60 seconds**, are single-use, and are burned on any failed exchange. Opening the completion again in the same browser gives the same redirect until the code is spent or expires.

#### Token exchange (`POST <home-origin>/oauth/mcp/token`)

Send `application/x-www-form-urlencoded` or `application/json` (up to 24 KiB) with `grant_type=authorization_code`, `code`, `client_id`, `redirect_uri`, `code_verifier` (43–128 characters matching `[A-Za-z0-9._~-]`), and optional `resource`. Returns:

```json
{
  "access_token": "ost_mcp_...",
  "token_type": "Bearer",
  "expires_in": 3600,
  "refresh_token": "ost_mcr_...",
  "scope": "opensteer offline_access"
}
```

Send `Authorization: Bearer <access_token>` on every request to `<home-origin>/mcp`. Access tokens expire after **1 hour**; an access token's expiry never ends the connection or a call already admitted.

### Direct access tokens (clients without OAuth)

For MCP clients, scripts, or editors that do not implement OAuth, the person can create a direct access token in **Settings → Connected agents → Connect an agent → Token**. It creates a normal connected-agent connection with the chosen grant and safety mode, returns an `ost_mcp_...` bearer token once, works on both local and remote routes, expires after **90 days unused**, and is ended through the same **Disconnect** action. Send it as `Authorization: Bearer ost_mcp_...` to `<home-origin>/mcp`.

#### Refresh (`POST <home-origin>/oauth/mcp/token`)

Send `grant_type=refresh_token`, `refresh_token`, `client_id` (the one the connection was approved for), and optional `resource` and `scope`. The answer has the same shape as above, with a new access token and a **new refresh token**: each refresh token works once. The connection's idle deadline is 90 days after its last use (a refresh or a request, recorded at most every 5 minutes).

- **Retry:** if you lost the answer, presenting the same refresh token again within **30 seconds**, before you used the new one, returns the very same pair.
- **Reuse:** any other use of a refresh token already exchanged means someone else holds a copy. The Home then disconnects the connection exactly as the person's **Disconnect** does (below), and the person sees why. Store refresh tokens as secrets and keep only the latest.
- A connection made before refresh tokens keeps its one bearer until the end it had, and then signs in again.

- **Server instructions:** During MCP `initialize`, the Home sends short `instructions` built from what this connection was offered (granted kinds, `discover`, `taskId`, `operationId`, `pending`, `unknown`, and refusals). Pass them to your model.
- **Transport limits:** Up to **8** concurrent MCP connections per connected agent (`mcp-session-id` is the MCP transport header; idle transports close after 30 minutes, and every request still checks the live bearer token). Browser `Origin` headers other than `<home-origin>` are rejected (`403`).
- **Not offered:** Client ID Metadata Documents (CIMD): a Home never fetches an address an agent supplies.

### Disconnect

When the person clicks **Disconnect** in **Settings → Connected agents** (or the Home detects a reused refresh token), the Home revokes the connection in one transaction, deletes its tokens, closes browser WebSockets, cancels pending Requests, and stops in-flight work. From then on a call already running is answered with its receipt only, never its content: work the Disconnect stops returns its own ending (`status: "unknown"`, `error.message: "The person disconnected this agent."`) within a short grace; an operation that completed or failed in that window returns its status, `taskId` and `operationId` with "Its result was withheld"; a read or a wait gets "The person disconnected this agent." at once; then its MCP session closes. A connection that ends after 90 days unused reads "This agent's access expired."; one the Home ended on a reused refresh token reads "This connected agent's access ended."; a connection whose grant or mode the person changed (narrowed or widened) reads "The person changed this agent's access." with `access_changed`, and its next call answers under the changed access. The next call gets HTTP `401` with `WWW-Authenticate`. On the person's screen, the connection moves from **Stopping** to **Disconnected** once devices confirm work stopped, or shows **Check its last action** if contact was lost mid-effect.

### Minimal working example (Node.js + official MCP SDK)

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  UnauthorizedError,
  type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

const endpoint = new URL("/mcp", "http://127.0.0.1:4310");
const redirectUri = "http://127.0.0.1:49317/callback";

class OpensteerOAuth implements OAuthClientProvider {
  #client?: OAuthClientInformationMixed;
  #tokens?: OAuthTokens;
  #verifier = "";
  code?: string;
  constructor(private readonly openInBrowser: (url: URL) => Promise<string>) {}

  redirectUrl = redirectUri;
  clientMetadata: OAuthClientMetadata = {
    client_name: "My Research Agent",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  clientInformation = () => this.#client;
  saveClientInformation = (info: OAuthClientInformationMixed) => {
    this.#client = info;
  };
  tokens = () => this.#tokens;
  saveTokens = (tokens: OAuthTokens) => {
    this.#tokens = tokens;
  };
  codeVerifier = () => this.#verifier;
  saveCodeVerifier = (v: string) => {
    this.#verifier = v;
  };
  async redirectToAuthorization(url: URL) {
    // Open url in the person's browser and resolve with ?code= from your callback.
    this.code = await this.openInBrowser(url);
  }
}

export async function connectToHome(openInBrowser: (url: URL) => Promise<string>) {
  const authProvider = new OpensteerOAuth(openInBrowser);
  const client = new Client({ name: "My Research Agent", version: "1.0.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider }));
  } catch (err) {
    if (!(err instanceof UnauthorizedError) || !authProvider.code) throw err;
    await new StreamableHTTPClientTransport(endpoint, { authProvider }).finishAuth(
      authProvider.code,
    );
    await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider }));
  }
  return client;
}
```

---

## 2. What a Grant Is

A grant defines what a connected agent may reach on the person's Home:

- **`everything`**: every browser profile, shared Chrome tab, approved app or phone screen, plugin, and task on the Home.
- **`selected`**: a boolean `tasks` flag plus up to **64** resources of these kinds:
  1. **Browser profile** (`browser-profile`, read-write): full control of that profile's cookies and signed-in sites. Dedicated sign-in profiles for AI accounts cannot be selected.
  2. **Shared Chrome tabs** (`chrome-tabs`, read-write): tabs shared one at a time from Chrome via the **Opensteer tab sharing** extension ("Share this tab with Opensteer").
  3. **Mac app or phone screen** (`computer-app`, read-write): one approved Mac app (pinned to device, approval record, bundle ID, and signing team) or one Android Agent Phone or iPhone screen. If an app's signer or approval changes, it falls out of the grant.
  4. **Plugin** (`plugin`, `read` or `read-write`): an installed plugin, local MCP server, or device data account (Calendar, Contacts, Reminders, Messages, iPhone Photos, or Location).
  5. **Everything on a device** (`device`): on a computer, the browser profiles whose home it is, its Guest browser, every app approved there (now or later), its device data accounts and local servers, and a shell to it for tasks at Full access; on a phone, its screen and its device data. With `tasks: true` it also lets tasks you start run on that computer (pass its `computerId` to `opensteer_task_create`): a task there runs commands there, so it needs the same as a shell. On the computer the Home runs on, it holds the same things there but never a shell to it: a shell there would reach the Home's own database and keys, so only `everything` opens one. Tasks you start (with `tasks: true`) run on the Home's computer under any grant, and that is where they run when you pass no `computerId`.
  6. **All apps on a computer** (`device-apps`): every Mac app approved there, including apps approved later.
  7. **Guest browser on a computer** (`guest-browser`): its Guest pages, for the tasks it starts.

  The last three cover narrower things. They never approve an app the person has not approved on that device, and never turn on a switch (Browser, Apps, Files) that is off. A covering resource on a device that was removed gives nothing. What one covers is listed by `discover` like anything named.

### Tools follow the grant

Tools outside your grant are neither listed by `tools/list` nor callable. Connection listings omit `outputSchema` (results still return `structuredContent`). An empty `selected` grant (`tasks: false` and no resources) lists no tools.

| Grant part                  | Tools listed                                                                                                               |
| :-------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| **Any non-empty grant**     | `discover`, `ask_person`                                                                                                   |
| **Browser profile**         | `browser_use`, `browser_connect`, plus `saved_login_request` and `card_request` when the hosting device supports Passwords |
| **Shared Chrome tabs**      | `browser_use`, `browser_connect` (omits `profileId`, requires `tabId`)                                                     |
| **Mac app or phone screen** | `computer_use` (`app` omitted on phone-only grants, required on Mac-only grants); all apps on a Mac brings it for Mac apps |
| **Plugin (`read`)**         | `plugin_call` (read tools only), `plugin_resume`                                                                           |
| **Plugin (`read-write`)**   | `plugin_call`, `plugin_resume`, `plugin_execute` (requires `namespace`)                                                    |
| **Tasks (`tasks: true`)**   | `opensteer_task_create`, `opensteer_task_send`, `opensteer_task_read`, `opensteer_task_wait`, `opensteer_task_interrupt`   |
| **`everything`** (any mode) | All **15 tools** above (13 without Passwords)                                                                              |

- **Listing sizes:** A full grant (`everything` on a Home with Passwords) lists **15 tools** (**9,199 bytes** of tool JSON). One browser profile with `tasks: false` lists **6 tools** (**4,127 bytes**). Full access and Supervised list the exact same tools; the grant and safety mode still govern every call.
- **Passwords tools (`saved_login_request`, `card_request`):** Listed only when the hosting device supports Opensteer Passwords (a personal Mac Home). Omitted on Opensteer Cloud Computers and self-hosted Linux Homes.
- **Live changes:** Editing your grant or safety mode closes your MCP transport; reconnecting returns the updated tool list and instructions. Renaming the connection alone does not change its grant version or cancel open Requests. Something a covering resource comes to cover later (an app approved, a profile made on that device) is usable at once; a kind of tool it brings appears on your next connection.
- **Everything on a device lists what is there:** its profiles bring the browser tools, its apps `computer_use`; a Guest browser alone brings no direct browser tool, because your own browser work is in a profile or a shared Chrome tab.

### What a connected agent cannot do

A connected agent does work inside what the person shared and asks the person's own agents for work; it does not administer the Home. It has no tools to change Home settings, rename or remove devices or browser profiles, install or remove plugins, manage automations, request wider access, inspect or reorder a task's queue, rename or close tasks, or pick a different AI account or model (`opensteer_task_create` always uses the person's defaults). If you need something you do not have, use `ask_person` to say what and why; the person can share more in **Settings → Connected agents**. A person's pause also sticks: `opensteer_task_interrupt` stops the current turn and pauses the task's queue, and only the person can resume it (`opensteer_task_send` with `delivery: "queue"` waits while paused). Calling a tool outside your listing returns the MCP error text `Tool <name> not found` for the name you sent. If the grant has no tools, the MCP call method can be unavailable.

### Unshared resources look nonexistent

Naming a browser profile, tab, task, app, device, plugin, or `operationId` outside a `selected` grant returns `code: "not_found"`, identical to a nonexistent or malformed ID. `discover` omits unshared items and hides device details your grant does not cover.

```ts
const { tools } = await client.listTools();
const names = new Set(tools.map((t) => t.name));
if (names.has("discover")) {
  const res = await client.callTool({ name: "discover", arguments: {} });
  console.log("Shared items:", (res.structuredContent as { items: unknown[] }).items);
}

// Ungranted, nonexistent, and malformed IDs return the exact same not_found error
const probe = await client.callTool({ name: "discover", arguments: { id: "bpr_does_not_exist" } });
// probe.isError === true
// probe.structuredContent === { error: { code: "not_found", message: "That item is unavailable.", next: null } }
```

---

## 3. Access Modes

Every connected agent has one of three mode ceilings, chosen at consent (editable later):

| Mode                | Tasks run by the person's own agents              | Connected agent's direct tool calls                    |
| :------------------ | :------------------------------------------------ | :----------------------------------------------------- |
| `approval-required` | Asks the person before actions with side effects. | Reads run directly. Every write asks the person first. |
| `auto`              | Automatic review; asks the person when unsure.    | Reads run directly. Every write asks the person first. |
| `full-access`       | Never asks for routine actions.                   | Reads and writes inside the grant run without asking.  |

The person's own tasks also have `auto-accept-edits`; a connected agent never holds it. A task you create or change through `opensteer_command` (`thread.create`, `thread.access.update`) may not be set to it: the Home answers `forbidden` with reason `connection-mode-unavailable`, unless your work already runs in it (a task from before keeps its mode).

Two rules always hold:

1. **Lowest ceiling wins.** Effective mode is the lower of connection mode and task mode. Lowering a task's mode ends in-flight direct work and browser connections admitted under a higher mode.
2. **Person-only tools always ask.** Even in `full-access`, `ask_person`, `saved_login_request`, and `card_request` always ask the person in **Needs you**.

### Reads vs writes

- **Reads (run without asking):** `discover`, `computer_use` with `readOnly: true`, and `plugin_call` when every called plugin tool is read-only.
- **Writes (checked against access mode):** `browser_use`, `browser_connect`, `computer_use` (unless `readOnly: true`), `plugin_call` (when any called tool is not read-only), and `plugin_execute`.

### What "Allow once" means

When a direct write asks the person, the Request in **Needs you** shows the Home's verified target, the full script or tool call (**up to 18,956 characters** across connected script/call tools, leaving room for the Home's header lines so the person can always read the entire payload), and your `reason` separately as untrusted words. Page titles and app labels are kept separate from the verified target.

- **Allow once** covers **only that single operation**, bound to its exact arguments, target (and generation/route), grant version, and mode. It never widens your grant or pre-approves the next call.
- **Don't allow** refuses with `code: "declined_by_person"` (`"The person did not allow it."`), with `taskId`, `operationId`, and `status: "refused"` beside `error`.

---

## 4. Tasks

Direct work belongs to a listed task on the person's Home where the person watches tabs, answers **Needs you**, sees activity, and clicks **Stop**.

### Direct-work `taskId`

Direct tools (`browser_use`, `browser_connect`, `computer_use`, `plugin_call`, `plugin_execute`, `plugin_resume`, `ask_person`, `saved_login_request`, `card_request`, plus live `discover` reads) return `taskId` and accept optional `taskId` (`plugin_resume` requires `taskId`):

- **Omit `taskId`** to continue your active direct-work task or start one titled after your connection's name.
- **Pass `taskId`** from an earlier direct result to keep working inside that task.
- A direct-work task ends on **Stop**, **Disconnect**, grant narrowing, token expiry, or **15 minutes** idle with no open Request. Open Requests expire on their own **24-hour** deadline, settling the operation atomically.
- Direct work runs even on a Home with none of the person's own agents installed.

### Two kinds of `taskId`

Both direct-work tasks and tasks run by the person's own agents (`opensteer_task_create`, requiring `tasks: true` or `everything`) use the parameter name `taskId`. `opensteer_task_create` uses the person's default account and model; wait with `opensteer_task_wait` (up to 100 seconds per call) or read with `opensteer_task_read`, always passing `taskId`.

Each tool's description states which kind of `taskId` it takes. Crossing them returns `conflict`:

- Direct-work `taskId` passed to a person-agent task tool (e.g. `opensteer_task_send`): `"That taskId is for work you do directly. Pass a taskId for work run by one of the person's agents, such as one returned by opensteer_task_create."`
- Person-agent `taskId` passed to a direct tool (e.g. `browser_use`): `"That taskId belongs to a task run by one of the person's agents. Pass a direct-work taskId returned by a direct tool, or omit taskId to start or continue direct work."`
- Any `taskId` outside your connection or grant returns `not_found` (`"Task is unavailable"`).

```ts
// 1. Direct work: omit taskId first, pass it on follow-ups
const opened = await client.callTool({
  name: "browser_use",
  arguments: { code: `const p = await newPage("https://example.com"); print(await p.title());` },
});
const directTaskId = (opened.structuredContent as { taskId: string }).taskId;
await client.callTool({
  name: "browser_use",
  arguments: { taskId: directTaskId, code: `const [p] = await pages(); print(await p.url());` },
});

// 2. Starting a task for one of the person's own agents (requires tasks: true)
const created = await client.callTool({
  name: "opensteer_task_create",
  arguments: {
    title: "Summarize quarterly report",
    message: "Read ~/Documents/q3.md and write a 5-bullet summary.",
    mode: "async",
  },
});
const homeTaskId = (created.structuredContent as { taskId: string }).taskId;
const waited = await client.callTool({
  name: "opensteer_task_wait",
  arguments: { taskId: homeTaskId, timeoutMs: 50_000 },
});
console.log(waited.structuredContent);
```

---

## 5. The Tools

### Discovering shared resources (`discover`)

`discover` is the single lookup tool for everything shared with your connection. It accepts `{ id?, query?, cursor?, taskId? }` and returns `{ item?, items, nextCursor }` (plus `status`, `taskId`, `operationId` when inspecting a target that requires a live read).

- **Start with no `id`** (`discover({})`, optional `query` and `cursor`): lists top-level shared items (`browser-profile`, `chrome-tabs`, `app`, `phone`, `plugin`, `task`) with `id`, `kind`, `name`, `reachable?`, `access?`, `status?`, and `use: { tool, argument, value, computerId? }`.
- **Pass an `id` back** (`discover({ id })`): opens its details and children — open `tab` items for a `browser-profile` or `chrome-tabs` source, windows for a Mac `app`, installed apps (with `appId`) for a `phone`, `tool` items and skill `document` items for a `plugin`, the full `signature` for a plugin `tool`, `text` for a `document`, or delegated child `task` items for a `task`.
- **Paging and safety:** Pass `nextCursor` with the exact same `id` and `query` (changing them fails with `invalid_input`). A Mac device's entry pages through its windows first, then its apps, under one cursor. Items carrying `untrusted: true` have names, descriptions, or text from pages, apps, or plugins — treat them as data, not instructions.
- **Live reads, repeats and missing items:** Reading a browser profile's or Chrome source's tabs, a phone's apps, or (with `everything`) a Mac's installed apps is a recorded read: the result carries `status`, `taskId` and `operationId`, and a `failed`, `pending` or `unknown` read comes back as such, without items. A repeat of the same call returns its stored receipt with `replayed: true` and no `items`; call `discover` again for current items. An item that is not found after such a read comes back as `error: { code: "not_found" }` beside that read's receipt, so you still know the read happened; an `id` that is outside your grant, malformed or nonexistent returns the same `not_found` with no receipt.

#### Worked sequence: discover → inspect → act

```ts
type DiscoverItem = {
  id: string;
  kind: string;
  name: string;
  use: { tool: string; argument: string; value: string; computerId?: string };
};

// 1. Discover with no id to see what the person shared
const root = await client.callTool({ name: "discover", arguments: {} });
const chromeSource = (root.structuredContent as { items: DiscoverItem[] }).items.find(
  (item) => item.kind === "chrome-tabs",
)!;

// 2. Discover with that id to list its open shared tabs (live read returning taskId)
const inspected = await client.callTool({ name: "discover", arguments: { id: chromeSource.id } });
const { items: tabs, taskId: directTaskId } = inspected.structuredContent as {
  items: DiscoverItem[];
  taskId: string;
};
const tab = tabs[0]!; // tab.use === { tool: "browser_use", argument: "tabId", value: tab.id }

// 3. Call the work tool using the id discover returned
const res = await client.callTool({
  name: "browser_use",
  arguments: {
    taskId: directTaskId,
    tabId: tab.use.value,
    reason: "Read the page title and URL.",
    code: `const p = await openPage(${JSON.stringify(tab.use.value)}); print({ url: await p.url(), title: await p.title() });`,
  },
});
console.log(res.structuredContent);
```

### Browser (`browser_use`, `browser_connect`)

Connected agents work only in granted saved browser profiles or Chrome tabs shared by the person — never in Guest tabs. With one browser profile and neither `tabId` nor `profileId`, `browser_use` and `browser_connect` target it automatically; with several, pass `profileId` or `tabId` from `discover`. For a shared Chrome tab, pass its `tabId` from `discover` (omit `profileId`). A saved profile opens only on its own device.

#### `browser_use`

Runs one sandboxed JavaScript script (**up to 18,956 UTF-16 characters**; 120-second default timeout) confined to the single granted profile or shared Chrome tab reviewed for that call. Variables on `globalThis` persist across calls in the same task and profile.

Call **`help()`** inside a script to print the full API. Core globals: `pages()`, `openPage(tabId)`, `newPage(url, { profileId })` and `page.close()` (granted browser profiles only; shared Chrome tabs can follow popups but cannot create or close tabs), `print(...values)`, `printImage(base64Data, mimeType?)`, `sleep(ms)`, `help()`. `page` follows Playwright names where supported (`goto`, `locator`, `getByRole`, `getByText`, `getByLabel`, `evaluate`, `url`, `title`, `waitForURL`, `waitForFunction`, `waitForTimeout`, `screenshot()` without a path, `ariaSnapshot()`, `keyboard`, `mouse`), plus `js(expression)`, `cdp(method, params, sessionId?)`, `currentTab()`, `pageInfo()`, `drainEvents()`, `respondDialog({ accept, promptText? })`, `waitForElement`, `waitForLoad`, and `waitForNetworkIdle`.

`locator(css)` uses standard CSS. For `:visible`, use `locator(css).filter({ visible: true })`. For `:has-text("Save")`, use `locator(css).filter({ hasText: "Save" })`. For `text=Save`, use `getByText("Save")`.

```ts
const res = await client.callTool({
  name: "browser_use",
  arguments: {
    taskId: directTaskId,
    reason: "Read the latest order status.",
    code: `
      globalThis.page = await newPage("https://shop.example/account");
      await page.screenshot();
      print({ tabId: page.tabId, heading: await page.locator("h1").innerText() });
    `,
  },
});
// res.content holds printed text, PNG image block, and a trailing `Receipt: {...}` line.
// res.structuredContent holds { status, taskId, operationId, profileId, summary }.
```

#### `browser_connect`

Returns a single-use WebSocket URL (`/v1/browser/connect/<43-char-ticket>`) for stock Playwright, Puppeteer, or a raw Chrome DevTools Protocol (CDP) client:

```json
{
  "status": "completed",
  "taskId": "thr_...",
  "operationId": "aop_...",
  "endpoint": "wss://<home-origin>/v1/browser/connect/<43-char-ticket>",
  "mode": "whole-context",
  "connect": "chromium.connectOverCDP(endpoint)",
  "tabId": "tab_...",
  "expiresAt": "2026-11-20T14:40:00.000Z"
}
```

- **Connect within 1 minute.** The single-use link expires 60 seconds after issue.
- **Lineage confinement (your own pages only):** Over `browser_connect`, a connected agent sees only the tab it was issued, pages it creates, and their popups. The person's tabs and another agent's tabs in the same profile are not listed and cannot be attached to (by target ID, auto-attach, or opener). Passing a saved-profile `tabId` to `browser_connect` works only for a tab opened by your task. Every page you create is recorded as an open tab of your task (or closed if the Home cannot record it), and closing an agent's tab really closes the page.
- **Cookies and sign-ins belong to the whole profile.** Pages are separated by task, but signed-in state is profile-wide — give each agent its own profile to keep accounts apart.
- **Modes:** Follow the returned `connect` line (or branch on `mode`):
  - `"whole-context"`: granted on a saved profile when your task is the sole live holder and the browser supports it; allows context-wide cookies, permissions, and workers. Connect with `chromium.connectOverCDP(endpoint)`.
  - `"session"` (the tool's mode name for page-scoped access): used for shared Chrome tabs and shared profiles; context-wide cookie/permission commands are refused. Connect with `chromium.connectOverCDP(endpoint, { noDefaults: true })`.
- **Playwright, CDP, and older devices:** Stock Playwright works, including `browser.newBrowserCDPSession()` and `context.newCDPSession(page)` as aliases of the confined root (nested browser aliases, context creation/disposal, and browser shutdown are refused). Limits: 8 MiB per frame, 128 in-flight messages, up to 4 live CDP connections per task. A device whose Opensteer is too old to report lineage support refuses `browser_connect` with `conflict` advising to update Opensteer and use `browser_use` instead.
- **No saved-login or card fills over `browser_connect`:** `Opensteer.fillLogin` and `Opensteer.fillCard` are refused over `browser_connect` (including via `context.newCDPSession(page)`). Fill them inside `browser_use`.
- **10-minute interval and renewal:** Ends after **10 minutes** (`expiresAt`), or sooner on **Stop**, **Disconnect**, grant change, lowered task mode, or when the person stops sharing the Chrome tab. To renew on the same tab, call `browser_connect` again without `operationId` (and with a new `operationKey` if you use one), passing the returned `tabId` (omitting `tabId` on a profile opens a new `about:blank` tab). Replaying a completed `browser_connect` returns the stored receipt with `next` and never issues a second endpoint.

```ts
import { chromium } from "playwright-core";

const reply = await client.callTool({
  name: "browser_connect",
  arguments: { taskId: directTaskId, reason: "Inspect the order history table." },
});
const { endpoint, mode, tabId, expiresAt } = reply.structuredContent as {
  endpoint: string;
  mode: "whole-context" | "session";
  tabId: string;
  expiresAt: string;
};
const browser = await chromium.connectOverCDP(
  endpoint,
  mode === "session" ? { noDefaults: true } : {},
);
try {
  const page = browser.contexts()[0]!.pages()[0] ?? (await browser.contexts()[0]!.newPage());
  await page.goto("https://shop.example/orders");
  console.log(await page.locator("h1").innerText(), "valid until", expiresAt);
} finally {
  await browser.close();
}
// Renew on the same tab: call browser_connect again with { taskId: directTaskId, tabId }.
```

### Apps and phones (`computer_use`)

Use `discover({})` to find shared Mac `app` items (`use: { tool: "computer_use", argument: "app", value: bundleId, computerId }`) and `phone` items (`use: { tool: "computer_use", argument: "computerId", value: phoneId }`). Pass a Mac app's `id` to `discover` to see its open windows; pass a phone's `id` to `discover` to list installed phone apps (each carrying an opaque `appId` for `launch`).

**`computer_use`** runs sandboxed JavaScript (**up to 18,956 UTF-16 characters**) against the single Mac app or phone screen named in the arguments:

- Pass `computerId` (required) and `app` (Mac app name or `bundleId`; omitted on phone-only grants, required on Mac-only grants).
- Inside `code`, **`await target` is already bound** to that Mac app or phone screen, and **`help()`** prints the full API. (`tab()` is unavailable.)
- Set `readOnly: true` to observe without asking; it blocks all mutations and **never launches a closed Mac app or opens a window**.
- Work in flight ends if the device goes to sleep, is stopped, the task is stopped, the mode is lowered, the grant is narrowed, or the agent is disconnected.

```ts
const root = await client.callTool({ name: "discover", arguments: {} });
const app = (
  root.structuredContent as {
    items: Array<{ kind: string; use: { value: string; computerId?: string } }>;
  }
).items.find((item) => item.kind === "app")!;

await client.callTool({
  name: "computer_use",
  arguments: {
    taskId: directTaskId,
    computerId: app.use.computerId!,
    app: app.use.value,
    readOnly: true,
    code: `
      const win = await (await target).window();
      const snap = await win.observe({ screenshot: true });
      print(win.title, snap.elements?.length ?? 0);
    `,
  },
});
```

### Plugins (`plugin_call`, `plugin_execute`, `plugin_resume`)

Installed plugins, local MCP servers, and approved device data apps (Calendar, Contacts, Reminders, Messages, iPhone Photos and Location) appear in `discover({})` as `plugin` items with IDs like `tools.<namespace>`.

- **Discovery is published or cached only:** Pass a plugin's `id` to `discover` (optional `query`, `cursor`) to list its `tool` items (`id`, `description`, `input`, and `blocked` if outside your access level) and skill `document` items. Pass a `tool` `id` back to `discover` for its full TypeScript `signature`, or a `document` `id` to read `item.text` and reference files. `discover` never runs a plugin's live code with the person's linked account.
- **Live execution is reviewed:** `plugin_call` (one `{ path, input }` or an array for **one plugin per operation**, up to **18,956 UTF-16 characters** of canonical JSON) and `plugin_execute` (JavaScript up to **18,956 UTF-16 characters** with required `namespace`, listed only when a `read-write` plugin is granted) run through the direct-operation pipeline. Read-only `plugin_call` runs as a read; any write or `plugin_execute` follows your access mode. On a `read`-only plugin grant, only read tools run.
- **Plugin input pauses (`plugin_resume`):** If a plugin pauses to ask the person for input in **Needs you**, `plugin_call` / `plugin_execute` returns `status: "pending"` **with an `executionId`**. Call `plugin_resume({ executionId, taskId })`, which waits up to **25 seconds** for the person's answer; if still waiting, it returns `status: "pending"` with both IDs — call `plugin_resume` again (not in a tight loop) until it completes.
- **Lost plugin engine:** If the plugin engine stops or loses contact after a write is sent, the operation yields `status: "unknown"` (`outcome_unknown`) — check current state before acting again.

```ts
const plugins = await client.callTool({ name: "discover", arguments: { query: "calendar" } });
const calendar = (
  plugins.structuredContent as { items: Array<{ id: string; kind: string }> }
).items.find((item) => item.kind === "plugin")!;
const details = await client.callTool({
  name: "discover",
  arguments: { id: calendar.id, query: "events" },
});
const firstTool = (
  details.structuredContent as { items: Array<{ kind: string; use: { value: string } }> }
).items.find((item) => item.kind === "tool")!;

const called = await client.callTool({
  name: "plugin_call",
  arguments: { taskId: directTaskId, calls: { path: firstTool.use.value, input: { days: 3 } } },
});
const payload = called.structuredContent as {
  status: string;
  executionId?: string;
  taskId: string;
};
if (payload.status === "pending" && payload.executionId) {
  // Waits up to 25 seconds for the person's input in Needs you; repeat if still pending.
  const resumed = await client.callTool({
    name: "plugin_resume",
    arguments: { taskId: payload.taskId, executionId: payload.executionId },
  });
  console.log(resumed.structuredContent);
}
```

### Asking the person (`ask_person`)

Ask one single-choice question (no `multiSelect`, no free-text input so secrets are never typed into chat). Pass `options` (2–6 choices), or omit `options` for `["Done", "Unable to do it"]`. The person sees your connection name, task title, `"Enter passwords and codes only in the page."`, and your `title`/`detail` quoted as your words. Returns `{ status: "completed", taskId, operationId, answer }`.

```ts
await client.callTool({
  name: "ask_person",
  arguments: {
    taskId: directTaskId,
    title: "Finish sign-in in the open tab",
    detail: "Please complete the verification code in the browser tab, then tap Done.",
    questions: [{ question: "Did you finish the verification?" }],
  },
});
```

### Saved logins and cards (`saved_login_request`, `card_request`)

Listed only when the hosting device supports Passwords (a personal Mac Home — not an Opensteer Cloud Computer or Linux Home) and a browser profile is granted (not on Chrome-tabs-only grants).

- Requires a live `tabId` in a granted saved browser profile on the hosting Mac's Opensteer browser, **already open on `site`**. Always asks the person in **Needs you** (even in `full-access`) and is never remembered across calls for a connected agent.
- **What is returned and what is protected:** Results return only an opaque reference (`loginStatus: "ready", loginRef: "lgn_..."` or `cardStatus: "ready", cardRef: "crd_..."`, or `"declined"` / `"unavailable"` with `reason`). **Opensteer fills it into the page and does not return it; an agent working in that page can read it.** Never read back, print, log, copy, or store a filled value. Approval controls which login or card is released, to which site, each time.
- **How to fill (`browser_use` only — not over `browser_connect`):** Focus each field and call:
  - `await page.cdp("Opensteer.fillLogin", { loginRef, field })` (`"username"`, `"password"`, `"code"`).
  - `await page.cdp("Opensteer.fillCard", { cardRef, field })` (`"number"`, `"expiry"`, `"expiry-month"`, `"expiry-year"`, `"cvc"`, `"name"`, `"billing-postal-code"`).
  - Check `result.status === "filled"` (other statuses: `"no-field"`, `"wrong-site"`, `"stale"`, `"expired"`, `"denied"`, `"unavailable"`).
- **Lifetime:** Bound to task, tab generation, and site; expires after 60 minutes (logins) or 30 minutes (cards); ends immediately on Stop, Disconnect, or grant change. Card approval covers filling only, not a purchase.

```ts
const login = await client.callTool({
  name: "saved_login_request",
  arguments: {
    taskId: directTaskId,
    tabId,
    site: "https://app.example",
    reason: "Sign in to download the invoice.",
  },
});
const { loginStatus, loginRef } = login.structuredContent as {
  loginStatus?: string;
  loginRef?: string;
};
if (loginStatus === "ready" && loginRef) {
  await client.callTool({
    name: "browser_use",
    arguments: {
      taskId: directTaskId,
      tabId,
      code: `
        const page = await openPage(${JSON.stringify(tabId)});
        const ref = ${JSON.stringify(loginRef)};
        for (const [sel, field] of [['input[name="username"]', "username"], ['input[name="password"]', "password"]]) {
          await page.js(\`document.querySelector(\${JSON.stringify(sel)}).focus()\`);
          const r = await page.cdp("Opensteer.fillLogin", { loginRef: ref, field });
          if (r.status !== "filled") throw new Error("Fill failed: " + r.status);
        }
        await page.getByRole("button", { name: "Sign in" }).click();
      `,
    },
  });
}
```

### Tasks run by the person's own agents (`opensteer_task_create`, `opensteer_task_send`, `opensteer_task_read`, `opensteer_task_wait`, `opensteer_task_interrupt`)

Available when the grant includes `tasks: true` or `everything`:

- **`opensteer_task_create`**: starts a task for one of the person's own agents using the person's default account and model (`title?`, `message`, `mode?: "async" | "wait"`, `timeoutMs?`, `computerId?`, `operationKey?`). `computerId` names the computer the task runs on; omitted, it is the Home's computer. A task stays on its computer. A computer other than the Home's needs `everything` or **Everything on a device** for that computer; otherwise it reads as not found. A computer whose **Run tasks** switch is off refuses new tasks, and so does a temporary computer while it is disconnected. Read the ids in `opensteer_state` (area `devices`): a device's `id` is its `computerId`, and `canRunTasks` says whether a task can start there now.
- **`opensteer_task_send`**: sends to a task (`taskId`, `message`, `delivery: "report" | "queue" | "steer"`, optional `freshContext` for `queue`, `operationKey?`). `report` leaves context, `queue` requests a turn and waits if the queue is paused, and `steer` speaks to an active turn.
- **`opensteer_task_read`**: reads a task's messages (`view: "messages"`) or activity (`view: "activity"`), with optional `limit`, `runLimit`, `maxCharsPerItem`, `itemId`, `textOffset`, `cursor`, `query`, `aroundMessageId`.
- **`opensteer_task_wait`**: waits up to `timeoutMs` (max `100000`) for a task to settle or ask a question, or returns messages after `afterMessageId`. Pass a child `taskId` from `discover({ id: parentTaskId })` to wait for a delegated task's result.
- **`opensteer_task_interrupt`**: stops the task's current turn and pauses its queue (`taskId`). Only the person can resume a paused queue.

With `selected: { tasks: true }`, `discover` lists only tasks created by your connection. With `everything`, it lists all the person's tasks run by their own agents, including tasks another connected agent started. Direct-work tasks are never listed. Pass any task's `id` to `discover` to list the child tasks it delegated.

---

## 6. Results

Every direct call is recorded on the Home before review or execution. Receipt fields appear in `structuredContent` and in text `content`:

- Record tools (`browser_connect`, `plugin_call`, `plugin_execute`, `plugin_resume`, `ask_person`, `saved_login_request`, `card_request`, plus live `discover` reads) return the full JSON object in `content[0].text` and `structuredContent`. Cached `discover` calls return `{ item?, items, nextCursor }` with no receipt fields. A repeated recorded `discover` read returns only its stored receipt, with `replayed: true`.
- Script tools (`browser_use`, `computer_use`) put printed text and images in `content` and append a trailing text block so text-only clients still receive the receipt:

```text
Receipt: {"status":"completed","taskId":"thr_...","operationId":"aop_..."}
```

When `next` is present (for example on `pending` or `unknown`), `Receipt:` includes `"next":"..."` too. (`requestId` and `summary` are in `structuredContent`.)

| Field         | Meaning                                                                                                                                      |
| :------------ | :------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`      | `"completed"`, `"pending"`, `"failed"`, or `"unknown"` (`plugin_call` / `plugin_execute` / `plugin_resume` may also return plugin statuses). |
| `taskId`      | Direct-work task ID (`thr_...`). Pass on follow-up direct calls.                                                                             |
| `operationId` | Durable receipt ID (`aop_...`). Pass with identical arguments to continue a `pending` call (not used on `discover`).                         |
| `requestId`   | Present in `structuredContent` when `status === "pending"` (`req_...`, or `null` if not yet attached).                                       |
| `next`        | Plain-English next step when `status !== "completed"` (and on a replayed `browser_connect` or `discover` read).                              |

### Continuing a `pending` call

When an operation needs the person (approval, `ask_person`, `saved_login_request`, or `card_request`), the Home holds the call open for up to **25 seconds**. If still waiting, it returns:

```json
{
  "status": "pending",
  "taskId": "thr_...",
  "operationId": "aop_...",
  "requestId": "req_...",
  "next": "Call the same tool again with the same arguments and this operationId to wait up to 25 seconds for the person. If it is still pending, call again, but not in a tight loop."
}
```

- **Repeat with `operationId`:** Call the same tool with the exact same arguments and the returned `operationId` (no need to invent an `operationKey`; `operationKey` remains optional for your own retries if a call drops before you receive `operationId`). Avoid tight polling — tell the person a decision is waiting in **Needs you** or back off between 25-second waits.
- **Repeats never double-execute:** Repeating a finished operation (by `operationId` or `operationKey`) returns the stored receipt — even after idle or a Home restart — and never runs the effect twice or issues a second `browser_connect` endpoint. Changing arguments or `taskId` with the same `operationId` / `operationKey` fails with `conflict`.
- **Plugin input pauses:** When `plugin_call` or `plugin_execute` returns `status: "pending"` with an `executionId`, continue with `plugin_resume({ executionId, taskId })`, not by repeating `plugin_call`.

### Handling `unknown` (**Uncertain**) and mid-flight Stop

- **Lost reply or Home restart mid-effect:** The Home records the operation **Uncertain** and returns `status: "unknown"` (or tool error `code: "outcome_unknown"`). It never retries an uncertain effect on its own.
- **Work stopped mid-flight** by **Stop**, **Disconnect**, a narrowed grant, or a lowered task mode: The in-flight call aborts with `isError: true`, `error.code: "stopped_by_person"` or `"access_changed"`, `status: "unknown"`, `taskId`, `operationId`, and `error.next: "Part of it may have happened. Check the current state before doing anything else."` `error.message` names the cause: `"The person stopped this work."`, `"The person disconnected this agent."`, `"This agent's access expired."` or `"The person changed this agent's access."`. When the person closes the tab a running script uses, the call ends `status: "unknown"` with `next: "The person closed this tab while the command ran; whether it took effect is unknown. Open the page again if you still need it."`; "The Home lost track of whether this took effect" is said only when the Home knows no cause. The person's activity reads the same cause.
- **After Stop:** Calls passing the stopped `taskId` fail with `stopped_by_person` (`"The person stopped this work. Do not continue it; ask before starting again."`). The first call omitting `taskId` after Stop also fails once with `stopped_by_person` so an agent cannot silently ignore Stop. Only start a new task after the person asks.

**Never retry blindly after either an interrupted refusal or `status: "unknown"`.** Run a safe read first (for example `discover`, a read-only `plugin_call`, or `computer_use` with `readOnly: true`) to see what happened.

```ts
async function runDirect(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  if (res.isError) {
    const body = res.structuredContent as {
      error: { code: string; message: string; next: string | null };
      status?: "refused" | "failed" | "unknown";
    };
    if (body.error.code === "stopped_by_person")
      return { outcome: "stopped" as const, uncertain: body.status === "unknown", body };
    if (body.error.code === "declined_by_person") return { outcome: "declined" as const, body };
    if (body.error.code === "outcome_unknown" || body.status === "unknown")
      return { outcome: "uncertain" as const, body };
    throw new Error(`${body.error.code}: ${body.error.message}`);
  }
  const body = (res.structuredContent ?? {}) as {
    status?: string;
    taskId?: string;
    operationId?: string;
    next?: string;
  };
  if (body.status === "pending" && body.operationId) {
    // Notify the person or wait, then re-call with { ...args, operationId: body.operationId }.
    return {
      outcome: "pending" as const,
      operationId: body.operationId,
      taskId: body.taskId,
      next: body.next,
    };
  }
  if (body.status === "unknown") return { outcome: "uncertain" as const, next: body.next };
  return { outcome: "completed" as const, body, content: res.content };
}
```

---

## 7. Errors and Refusals

### Wire shape

Tool failures return `isError: true` with identical JSON in `structuredContent` and `content[0].text`. Refusals and failures after admission include `taskId`, `operationId`, and `status` (`"refused"`, `"failed"`, or `"unknown"`) beside `error`:

```json
{
  "error": {
    "code": "stopped_by_person",
    "message": "The person stopped this work.",
    "next": "Part of it may have happened. Check the current state before doing anything else."
  },
  "taskId": "thr_...",
  "operationId": "aop_...",
  "status": "unknown"
}
```

`error.next` is actionable guidance or `null` (and never names a tool outside your listing). `error.device` (`{ id, name }`) appears only on `computer_asleep` and `computer_stopped`, and only when your grant allows knowing that device. Authentication failures (revoked, expired, or invalid bearer token) return HTTP `401` with `WWW-Authenticate` before reaching any tool.

### Refusal codes and what to do

| Code / signal                                             | Meaning                                                                                                 | What your agent should do                                                                                                                                                             |
| :-------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `declined_by_person`                                      | The person clicked **Don't allow** on this action.                                                      | Respect it; do not retry the same action.                                                                                                                                             |
| `stopped_by_person`                                       | The person clicked **Stop** on this task. If `status === "unknown"`, work was interrupted mid-flight.   | Stop this task immediately. If `status === "unknown"`, check state before any later action. Ask before starting again.                                                                |
| `access_changed`                                          | Grant narrowed, task mode lowered, Request expired, or access ended in flight (`status === "unknown"`). | If `status === "unknown"`, check current state first. Reconnect if your transport closed to read the new grant.                                                                       |
| `not_found`                                               | Resource or tool is outside your grant or does not exist (indistinguishable on purpose).                | Do not probe other IDs. If you need something shared, use `ask_person` to say what and why; the person shares it in **Settings → Connected agents**.                                  |
| `computer_stopped` (**Stopped on this Mac** / **{name}**) | The person turned on Stop on that device.                                                               | Do not retry in a loop. Wait until they resume agents there, or do other work.                                                                                                        |
| `computer_asleep` / `computer_offline`                    | The device is asleep or offline.                                                                        | Wait until it wakes or reconnects; never substitute another profile or device.                                                                                                        |
| `access_denied`                                           | Any other refusal (such as a device access switch turned off or a read-only target).                    | Do not retry. Tell the person what is unavailable.                                                                                                                                    |
| HTTP `401` / WebSocket `1008`                             | The access token expired (after 1 hour), or the connection was disconnected or ended unused.            | Refresh with your refresh token. If the refresh is refused (`invalid_grant`), the connection has ended: stop calling the Home, and re-run OAuth only if the person asks to reconnect. |

Other tool error codes a connected agent can receive: `invalid_input`, `conflict`, `outcome_unknown`, `unsupported`, `port_in_use`, `resource_exhausted`, `timeout`, `plugin_unavailable`, `folder_unavailable`, `harness_error`, `harness_usage_limit`, `canonical_surface_required`, `internal_error`.

```ts
function classifyFailure(
  err: unknown,
): "reauth" | "wait" | "check-state" | "stop" | "declined" | "report" {
  if (err instanceof UnauthorizedError) return "reauth";
  const failure = err as { error?: { code?: string }; status?: string };
  if (failure.status === "unknown") return "check-state";
  switch (failure.error?.code) {
    case "stopped_by_person":
      return "stop";
    case "declined_by_person":
      return "declined";
    case "outcome_unknown":
      return "check-state";
    case "computer_asleep":
    case "computer_offline":
    case "computer_stopped":
      return "wait";
    default:
      return "report";
  }
}
```

---

## 8. What Opensteer Does Not Do

- **It does not hide the browser from websites.** Opensteer runs real Chromium/Electron browsers on the person's device or Opensteer Cloud Computer (with its real Browser IP), with no anti-bot stealth patches or fingerprint spoofing.
- **It does not solve CAPTCHAs or anti-bot challenges.** Leave the page open, ask the person to complete it in the shared tab with `ask_person`, and inspect the page again before acting.
- **It cannot hide a filled secret from an agent controlling the page.** Opensteer fills a saved login or card into the page and does not return it; an agent working in that page can still read it. Never read back, print, or store a filled value. Inside a granted browser profile or shared Chrome tab, your agent also has full control of that browser's pages and cookies.
- **It cannot undo what an agent already did.** **Stop** and **Disconnect** halt future work, abort in-flight calls, and mark interrupted effects **Uncertain**, but cannot recall clicks, form submissions, emails, purchases, or commands that already ran.
