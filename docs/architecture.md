# Architecture

Opensteer is the operating system for AI agents. A person connects their devices once, brings any
AI agent onto their real browser, apps, phone and files, and works alongside them from desktop,
web or phone.

There are two product names: **Opensteer** and **Opensteer Cloud Computer**. Everything else a
person reads is plain words.

| Noun       | What it is                                                                                                                                                                                                                                                                                                                            | In code                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Home**   | The one place a person's browser profiles, apps, plugins, tasks and rules live. It is the Host, its PostgreSQL and its own computer, which holds Agent home and runs tasks by default. It runs on their own Mac, on a Linux server or on an Opensteer Cloud Computer.                                                                 | A `personal` Deployment (`apps/host`). A Mac Home listens on loopback; a Linux Home has a public HTTPS origin. Both are the same kind. |
| **Device** | Something an agent acts through: a Mac, a Linux server, an Android Agent Phone, an iPhone screen driven through a Mac, a Chrome the person shares tabs from. It is connected once, has its own switches, and dials the Home. A computer the person connects also runs tasks.                                                          | `devices` and `device_drivers`, served by a Runner (`apps/runner`), the Agent Phone app or the tab sharing extension.                  |
| **Agent**  | Any AI agent. A **connected agent** is one the person already uses elsewhere (Claude, ChatGPT, Cursor, an agent someone built) that connects over the Model Context Protocol with ordinary sign-in and consent. **Your own agents** are the coding agents Opensteer runs on the person's computers (Claude Code, Codex and the rest). | An `AgentConnection` with an `AgentGrant` for a connected agent. A `Run` of a task for the person's own agents.                        |
| **You**    | The person, on phone, web or desktop. They decide what each agent gets, answer what needs them, watch the work and stop it.                                                                                                                                                                                                           | Owner sessions of the `@opensteer/client` clients (`apps/web`, `apps/desktop`, `apps/mobile`).                                         |

## The one authority rule

An effect happens only if every term that applies allows it, all at once:

> the person's ownership ∩ the connected agent's grant (when the work descends from a connection)
> ∩ the task's mode ∩ the device's switch ∩ the target's own approval.

The terms are intersected. None of them outranks another, and none widens another. An answer from
the person allows one operation inside the grant; it never widens the grant.

The rule is resolved in one module, `packages/database/src/resource-access.ts`:

- `admitExecution` says whether an execution may act at all. It resolves who the work is for from
  the binding the Home issued (`run:`, `thread:`, `trigger:`, `watch:`, `session:`), never from
  what a caller says. It checks the owner and that the execution is still live. When nothing
  resolves, the answer is a refusal, never Full access.
- The connection's standing is read in one statement by one function: its grant, grant revision,
  consent version, mode ceiling and its state (`readConnectionStanding`, with `connectionState`
  in the same `SELECT`). The same statement reads what the grant's covering resources cover now
  (`grantCoverage`), so the grant every later check sees is the grant as the Home holds it
  (`grantAsHeld`). Every reader of where a connection stands is a view of that statement.
- The effective mode is the lowest mode in the lineage (connection, task and Run;
  `minThreadAccessMode`), read at the moment of the effect. The modes from lowest to highest are
  `approval-required` (shown as Supervised), `auto-accept-edits`, `auto` and `full-access`. A
  connected agent holds only Supervised, Auto or Full access (`connectedAgentAccessModes` in
  `packages/core/src/agent-grants.ts`): Auto-accept edits would ask before each of its own direct
  actions exactly as Supervised does. The Home refuses it at consent and on an edit, and its lineage
  may not set a task to it unless its work already runs at it. A chat has no direct actions and may
  hold any of the four, as the person's own tasks may.
- `authorizeTarget` checks one concrete target against the grant. The device's switch
  (Browser, Apps, Files) and the person's own approval of an app are checked by the services that
  own them (`apps/host/src/administration/device-access.ts`, the app and device services) as the
  last two terms. A covering resource never stands in for either.

Why one module: every enforcement point (tool call, tab, browser, Chrome tab, app, plugin, CDP
attach, the dispatcher that starts a Run, the inbox that accepts input) asks the same question
and gets the same answer. A new path that makes its own decision is the most likely way to break
the product.

The person's own agents, with no connection in their lineage, are not changed by any of this.
Their mode is the Run's or the task's. New tasks start in Full access.

## Connected agents and their grant

### The grant

```ts
type AgentGrant =
  | { scope: "everything" } // what the person's own agents can reach
  | { scope: "selected"; tasks: boolean; resources: AgentGrantResource[] };

type AgentGrantResource =
  | { kind: "browser-profile"; profileId }
  | { kind: "chrome-tabs"; sourceId } // tabs the person shares from one Chrome
  | { kind: "computer-app"; approvalId; deviceId; app } // a Mac app (bundle id, team id) or a phone screen
  | { kind: "plugin"; target; access: "read" | "read-write" } // installed plugin, local MCP server or device data account
  // Covering resources: broader things that cover narrower ones on one device.
  | { kind: "device"; deviceId } // everything on that device
  | { kind: "device-apps"; deviceId } // every Mac app approved on that computer, now or later
  | { kind: "guest-browser"; deviceId }; // that computer's Guest browser
```

The types and the matching rules are in `packages/core/src/agent-grants.ts`. A selected grant
holds at most 64 resources, each named once.

**What a covering resource covers.** Coverage is decided only by `agentGrantAccess` and, for
things whose device only the Home knows, by `grantCoverage` in the standing read; it is listed
for approvals by `grantedDeviceApprovals`.

| Covering resource | On a computer                                                                                                                                                                                                                                                                                                                    | On a phone                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `device`          | browser profiles whose home is that computer (its own Runner, never where a session runs; never the AI engine sign-in profile), its Guest browser, every app approved there, its device data accounts and local servers, a shell to it and, with `tasks`, its tasks running there (no shell on the computer that hosts the Home) | its screen and its device data |
| `device-apps`     | every Mac app approved there                                                                                                                                                                                                                                                                                                     | nothing (refused when written) |
| `guest-browser`   | its Guest browser                                                                                                                                                                                                                                                                                                                | nothing (refused when written) |

- Approvals stay the person's: a covering resource covers approval **rows** while they stand
  (connected, not blocked, device not removed), at the row's own access. An app never approved
  on that Mac is not reached. An app approved later is covered from the next read, with no change
  to the grant; on a Mac whose app approval is automatic that means no step at all. Named
  `computer-app` resources keep their pinning (row, device, signer); a covered row is pinned by
  being the person's approval.
- A shell to the device needs `device` (or `everything`) and an effective mode of Full access, the
  same mode rule as any lineage shell (`apps/host/src/shell/shell-hub.ts`). Files, forwarding and
  mini-apps are not a device's: only `everything` holds them.
- A task on a computer runs commands there, so a selected grant's tasks run on a computer other
  than the Home's own only where it holds `device` for that computer, the same term as its shell
  (`lineageHoldsComputer`; see "Where a task runs").
- On the computer that hosts the Home (`devices.kind = 'home'`), `device` holds everything in the
  table above except the shell: the standing read (`grantAsHeld`) holds it as what it covers there,
  by name, and not as itself, so a shell there reads as outside the grant. Such a shell would run
  beside the Host and reach its database and keys, which is `everything`. The connection's tasks
  run on that computer with `tasks` alone, under their own mode.
- A connection's own browser work is in a profile or a shared Chrome tab: a Guest browser it holds
  is for the tasks it starts (their tabs, through `apps/host/src/tabs/tab-authority.ts`).
- A covering resource on a device that is removed, or is no longer the person's, grants nothing:
  the standing read leaves it out. It stays in the stored grant as the person left it, so their
  other edits keep it, but it cannot be written anew. Device ids are never reused, so another
  device never inherits it.
- `everything` is not "every device": it also holds the person's own tasks, settings and the
  Home's commands. `tasks` means the same as before; it does not need a device.
- A chat only you can message may hold covering resources (`chatGrantShape`); a chat anyone can
  message may not.

- **`everything`** reaches what the person's own agents can reach, through the tools offered to
  connected agents.
- **`tasks`** lets the agent ask the person's own agents to work. Those agents use the files,
  commands, credentials and network of their account on the computer the task runs on, under the
  task's mode.
  Consent says: "Opensteer can stop what happens next, but can't undo what an agent already did."
- **A browser profile** gives full control of that profile, including every site signed in there.
  There is no cookie blocklist and no per-site allowlist. Consent offers existing profiles and a
  new dedicated profile, which starts signed out and is marked Recommended.
- **A granted thing that changed is not granted.** An app with another signer or a new approval
  row, or a phone screen with another definition, no longer matches. Profiles match by exact id.
- **The grant is one validated value on the connection row** with a revision that only goes up.
  An edit names the revision it expects. Renaming a connection does not change the revision;
  changing the grant or the mode does. Whether a change narrows is decided over the two grants as
  the Home holds them now (`connectionGrantsAsHeld`, `agentGrantNarrowed`): removing or replacing a
  covering resource narrows, replacing named things with one that covers them does not.

A connection also has a label, the mode ceiling the person chose (default Supervised; Supervised,
Auto or Full access for a connected agent, any of the four for a chat), a consent
version, when its sign-in finished, an idle deadline (90 days after its last use) and a revocation
time with its cause (the person, or a reused refresh token). Connections made before direct
work existed have `everything` at consent version 1; direct tools need a consent made on the
current screen (version 2). A version-1 connection is listed none of the direct tools, so what it
is shown is what it can call: the listing and the call ask the same consent rule.

### How a connected agent connects

Connected agents reach the Home at `<origin>/mcp` (`/internal/v1/mcp` stays as the Runners' path
and a legacy alias for connected agents; `/mcp` rejects non-connection credentials). A connected
agent signs in over OAuth 2 with PKCE (S256) and a public client, or uses a direct access token the
person creates in Opensteer (`apps/host/src/mcp/connections/`).

- **Registration** is stateless. The `client_id` the Home returns is a document the Home signed,
  listing the client's name and up to five redirect addresses (`https:`, or `http:` on loopback).
  Client ID metadata documents are not built.
- **Route-kind resource binding.** OAuth connections bind to the route kind they signed in on
  (`opensteer:mcp/local` on loopback, `opensteer:mcp/remote` on HTTPS), so active access tokens
  keep working across `/mcp` and `/internal/v1/mcp` or while a legacy domain alias is still routed
  alongside a rehomed origin, while still separating loopback from remote routes. Stateless OAuth
  `client_id` tokens remain bound to the origin that issued them, so refresh stays pinned to that
  origin and re-signing in is required once a retired legacy domain stops routing. Protected-
  resource metadata is served per path (`/.well-known/oauth-protected-resource/mcp`,
  `/.well-known/oauth-protected-resource/internal/v1/mcp`, and bare
  `/.well-known/oauth-protected-resource` pointing to `/mcp`).
- **Tokens.** An OAuth access token lasts an hour; a refresh token rotates on each use. A person can
  also create a direct access token (`connection.token.create`, `personView` — `not_found` to all
  agents and Runs) for MCP clients that do not implement OAuth: it uses the same `ost_mcp_` bearer
  format, binds to `opensteer:mcp/any`, holds the same `AgentGrant` and safety mode, and is shown
  once. All tokens are kept only as hashes (`agent_connection_tokens`), retired refresh tokens a
  while longer so their reuse is recognised. A connection is live from creation until it is revoked
  or goes 90 days unused (`connectionState`); an OAuth access token's own expiry is never a
  connection event. A reused refresh token, other than one retry of the last within 30 seconds,
  revokes the connection through the same transaction as the person's Disconnect.
- **Silent-401 diagnostics.** Unauthenticated or rejected requests to `/mcp` that do not proceed to
  OAuth (`/register` or `/authorize`) are recorded in a bounded in-memory ring buffer
  (`connections.attempts.list`, owner session only, storing agent family, route, timestamp and
  reason — never raw headers or secrets) so the Connect dialog can offer an access token when an
  agent does not support OAuth.
- **The sign-in belongs to the browser that started it.** Each `/authorize` mints a new binding
  for that browser's cookie (a `__Host-` cookie on HTTPS; never a value the browser sends), and
  only that browser reads the sign-in's 6-digit code and finishes it; a request id from a link or a
  QR code reads nothing. An approval carries the code, which the starting page reads itself and any
  other device has the person type. So the code stops an approval from a device that cannot see the
  starting page. It does not stop the person approving, in their own browser, a sign-in that
  someone else's link started there: that browser is then the starting browser. The consent screen
  is what protects that case (who is asking, where the code goes, "Only allow this if you started
  it yourself."). The code is never returned by the Home's API; the approving device sends it. The
  person's apps list waiting sign-ins (never their codes); one is "expected" only when it is
  verified as the agent the person just chose to connect and is its only sign-in since.
- **Sign-in capacity** is counted per client address, as far as the route vouches for it: the
  edge's `CF-Connecting-IP` only on the account route, the connection's own address elsewhere. One
  address holds at most three waiting sign-ins and four held status requests; only a newer sign-in
  from the same address replaces one, never one presenting the same client id from elsewhere.
- **What the Home can prove** about a client: its fingerprint (a hash of the `client_id`) and the
  redirect address the person consented to. The name a client gives itself is shown as its own
  claim ("It calls itself: …"). A loopback redirect is "an app on this computer".
- **Consent** is on the Home. The person picks everything or a selection, the mode ceiling and a
  name. Every consent says "Only allow this if you started it yourself." Each consent is its own
  connection with its own grant and its own credential.

### The signed agent directory and what "verified" means

The Opensteer account service publishes one signed list of known agents (`GET
/v1/agent-directory`, `apps/control-plane/src/agent-directory/`). Each entry has a display name
and the exact HTTPS origins it is verified by. The Home fetches it from its configured account
origin over HTTPS, checks the signature against that origin's published keys, and caches it (refresh every 15 minutes; a copy is usable for 24 hours).
A Home never fetches an address an agent supplies. See [agent-directory.md](agent-directory.md).

- **Verified** means the redirect address the person consented to has exactly the origin of a
  directory entry. The consent heading then shows that entry's name with a verified mark.
- **Anything else is unverified**: heading "An agent wants to connect", with its own name shown
  as its claim.
- Consent uses the cached copy. A Home that has never accepted a copy waits at most two seconds
  for one, then shows everything as unverified.
- If the directory later removes the origin, the connection shows "No longer verified since
  {date}" and offers Disconnect. The Home never disconnects on a remote list's
  say-so. If verification changes between the consent screen and the approval, the approval is
  refused with `consent-verification-changed` and the person looks again.

### What a connected agent is shown

The tool list is built from the grant (`packages/agent-tools/src/tools-for.ts`). A tool the grant
does not imply is neither listed nor callable.

| Grant part        | Tools it brings                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| any grant         | `opensteer_commands`, `opensteer_command`, `opensteer_state`, each cut to what the grant holds                           |
| any part below    | `discover`, `ask_person`                                                                                                 |
| a browser profile | `browser_use`, `browser_connect`, `saved_login_request`, `card_request`                                                  |
| Chrome tabs       | `browser_use`, `browser_connect`                                                                                         |
| an app or phone   | `computer_use` (all apps on a Mac, or a whole Mac, brings it for Mac apps)                                               |
| a plugin          | `plugin_call`, `plugin_resume`; `plugin_execute` with read-write                                                         |
| `tasks`           | `opensteer_task_create`, `opensteer_task_send`, `opensteer_task_read`, `opensteer_task_wait`, `opensteer_task_interrupt` |

The saved-fill tools require a managed browser profile and the Home's Passwords broker.
`discover` lists shared resources and returns IDs for use in later calls. Open a task's entry to
find child tasks and use their IDs to read or wait for results. If the person pauses a task
queue, messages sent in queue mode wait there until the person resumes it.

An `everything` connection lists all 18 tools on a Home with Passwords. Full access and Supervised
list the same tools, and the grant and access mode still govern each call. Connections have no
separate settings tools or output schemas: a change to the Home is `opensteer_command`, through
the one door below. Shared Chrome tabs and device apps are found with `discover`. Server instructions are built from the same grant, and
`apps/host/src/mcp/connection-contract.test.ts` checks the exact tools for each grant shape,
covering resources included. The tools, descriptions, instructions, `discover` and
`opensteer_state` read the grant as the Home holds it, so they name what a covering resource
covers now and nothing else; a whole device with nothing on it yet lists no browser tool. A
selected grant's instructions say how to ask for more: with `ask_person`, saying what and why;
the person shares more under Connected agents. No tool names what it does not hold.
Listing sizes are pinned in `tests/agent-context-budget.json`.

**Outside the grant reads exactly like non-existent.** A refusal about a target the connection
may not know of is rewritten to `not_found` with a fixed message and no advice
(`apps/host/src/mcp/agent-tool-failure.ts`, `packages/agent-tools/src/results.ts`). For Requests,
a task's `status` is the task's own state and stays truthful while any Request outside the caller's
authority stays hidden (absent from lists, counts, text, and asker). Pinned by
`packages/agent-tools/src/results.test.ts` and `apps/host/src/mcp/lineage-visibility.integration.test.ts`.

### How a connected agent's calls are served

A connected agent's MCP is stateless (`apps/host/src/mcp/opensteer-mcp-service.ts`). Its
`initialize` is answered and nothing of it is kept: an idle connection holds no session, memory or
timer. Every later request is served on a one-request session under the `mcp-session-id` it
names, which lives exactly as long as that HTTP call. There is no server-to-client stream (a GET is
405). A retried call keeps its operation: the key is the connection, the session id, the request
id and the tool (`mcpToolCallId`), never a stored session, so the same request after a lost answer
replays and does not run twice.

- **Its tool list** is built per authority and cached by the connection, its grant revision, its
  mode, its consent version and the passwords switch, so a change to any of them builds a new list
  and two connections never share one. The list is presentation only: every call is still checked
  against the grant as it stands (`assertToolOffered`, the targets, the tool's own authorization).
- **Its standing** is read by its connection, never by the bearer a call arrived with, which may
  expire or rotate while the call runs. A call in flight ends when its connection's authority
  ends or changes: a Disconnect, an expiry or a narrowing at once (`closeLineage`, and every Home
  frame that may move standing re-reads it); a widening or a raised mode, which stops nothing, when
  the next request names the same `mcp-session-id`, as a held session would learn it. Frames that
  only say what an agent is doing (`host.agent-working-in`, `host.connected-agent-activity`)
  re-check nothing.
- **Capacity.** 256 calls in flight at most; 32 of them only the person's own Runs and programs
  may take. A connection holds at most 32 in flight (a call on a session id the Home never stored,
  and an initialization while it registers, count once each), and takes one of the last 32 shared
  slots only while it holds fewer than four, so a few busy connections cannot leave every other
  connected agent at 503.

### Delegation never widens authority

### Delegation never widens authority

Everything that can run later carries the connection it came from: tasks
(`threads.origin_connection_id`, inherited by child tasks), queued inputs, Runs and their
attempts, automations, their occurrences and attempts, Watch activations, and plugin executions.

- A Run with a connection in its lineage gets the lower of the modes and only the tools,
  resources and plugins the grant holds.
- A `selected` connection sees and touches only tasks in its own lineage. Only an `everything`
  connection may send to the person's own tasks. This is checked when input is sent, dequeued and
  claimed, and when a Run starts.
- When a connection is revoked or expires, everything descended from it has no authority.

### Where a delegated task sits

The person's sidebar tasks are the tasks with no parent (`isSidebarTask`,
`packages/database/src/sidebar-task.ts`). A delegated task is placed inside its delegating task
(`threads.parent_thread_id`) unless the delegation passes `topLevel` or comes from Voice; then it is
in the person's task list. Placement never decides where a result returns: that is the
`delegations` row, so a task at the top still returns to its delegator, and every delegated task
keeps its delegator's `lineage_root_thread_id`. The Threads above a task are its parent, or the
delegator of its open delegation, followed up (`threadsAbove`); delegation depth counts them.

A Run in any task, inside another or not, may `ask_person`, `send_to_person` and `show_to_person`.
Only the guide steers a delegated Run to report to its delegating task unless told to reach the
person. An explicit `send_to_person` notifies from any task but a background job, while a nested
task's routine replies notify nobody; a show names the Threads above the Run (`aboveThreadIds`), so
a device showing any of them acts on it.

## Direct work

A connected agent can also act itself, with the same general primitives the person's own agents
have. There are no per-site or per-app tools.

### One door

Every direct call goes through one function, `AgentSessionService.run()` in
`apps/host/src/agent-sessions/agent-session-service.ts`. That covers `browser_use`,
`browser_connect`, `computer_use`, `plugin_call`,
`plugin_execute`, `plugin_resume`, `saved_login_request`, `card_request` and `ask_person`.

A change to the Home is a second door, the same for every sender: `dispatchCommand`
(`apps/host/src/commands/dispatch.ts`), admitted by `admitCommand`. The older task tools
(`opensteer_task_create`, `_send`, `_resume`, `_queue`, `_configure`, `_update`,
`opensteer_request_answer`, and a chat's messages, which reach the same tools) build their table
command and send it through it, so the table's lineage and widening faces apply to your own agents
as to a connected agent. What stays outside it is one of three kinds: a Run's or program's own
tool under its own admission in `packages/database/src/resource-access.ts` (delegation, tabs, apps,
plugins, Requests to the person, with the door's own answer where the two could differ, as for an
app's start); a step that can only take authority away (cancel, interrupt, Stop, withdraw); or an
identity step under its own proof (sign-in, the Cloud Computer claim, the consent screen, a
Runner's or a device's signed frames).

When the door asks the person instead of acting, the Request holds the proposal, and approving runs
exactly that, as the person (`apps/host/src/commands/requests.ts`). An ask belongs to its
proposer's lineage: one of your own agents' to its task, so it waits after the Run that sent it
ends and approving it continues the task; a connection's (its direct session, or a Run or
automation working under it) to that connection, re-admitted as the connection stands then, never
as the task's own origin. What ends an automation's asks is a decision or a loss of standing,
never bookkeeping: the person's pause or archive, or a pause for lost standing, refuses them when
the person approves (a later sweep only tidies); a one-shot that archives itself because its one
firing completed keeps them. A database-only effect of an approval is decided at the approval's
commit: the proposer stood when the person's approval committed, and nothing leaves the Home. An
outside effect is admitted once more where its attempt is recorded, before anything leaves. The
person's approval is the person's act: a Stop of the Run that lands after the approval committed
does not undo it.

Each call is one reviewed **operation** of an **agent session**:

- A session is anchored one-to-one to a listed task whose worker is the connected agent
  (`agent_sessions`). The existing Tasks, Tabs, Watch, Needs you and Stop surfaces show that work.
  The task never starts a Run of the person's own agents and accepts no typed input. A Home needs
  no engine for it.
- A session starts with the first direct call and ends on Stop, Disconnect, expiry, narrowing,
  Done, or 15 minutes idle. The idle limit counts from the session's last work: a call's start, an
  operation's end, or a raw browser connection's close. Idle expiry waits while an operation is
  handed off, a Request is open, or a raw browser connection (`browser_connect`) is open.
  An open session is a lease, not a claim that the agent works: see "What the person sees as
  working" below. An immediate Done interrupts in-flight work just as it does for a Run, ends the session
  in the same commit, and releases its tab and device holds through session cleanup. A Run can
  mark its own task Done at the end of its turn. The connection stays active. Reopening the task
  does not reopen the session. Direct tools take an optional `taskId`: left out, the call continues the connection's
  current session or starts one. Every result carries it.
- If narrowing leaves a session active, the Home aborts its older operations. After settlement it
  releases their tab holds and clears Watch, unless a call under the new grant has already started
  in the session. That call owns the session's places.
- An operation (`agent_operations`) is written before review or dispatch. It records the caller,
  an operation key and id, a digest of the arguments, the concrete target and its generation, the
  grant revision, the effective mode, who decided (`structural-read`, `full-access`, `person`,
  `refused`; a past `reviewer` decision stays readable as recorded), the hand-off time and the
  outcome: `completed`, `failed`, `refused` or `unknown`.

### What the person sees as working

A connected agent's own thinking between calls is never seen: MCP has no signal for a turn's end,
and the Home asks for none. What the Home can prove, and all it says, is kept by one registry in
the Host's memory (`AgentLiveWork`, `apps/host/src/agent-sessions/agent-live-work.ts`), fed only
from where work runs: `AgentSessionService` brackets each handed-off operation, and the standard
CDP route each raw browser connection from the moment the browser admits it until its relay ends
(released once, whichever way it ends), as the work of the `browser_connect` that issued its
ticket, on that browser. A session is **acting** while an operation runs or a raw connection is
attached, and for `agentActingWindowMs` (15 seconds, the same window as a browser's and an app's
acting presence) after the last of them ends, so calls in quick succession read as one stretch of
work. It also keeps where the latest command went, between calls, for Watch. The idle sweep
counts work this process saw (an attached connection, or work within the idle limit) before the
database hears of it.

Each change goes to the person who owns the Home alone, as the session's whole state in one
notice (the released `host.agent-working-in` frame; everything after the place is optional), and
every session's state is told again as their socket attaches. Work runs only in this process, so
a restart that forgets it is the truth. Every surface reads one rule (`sessionActing`,
`packages/client/src/host/agent-live.ts`): the task's current session works only while its record
says so. No record proves nothing (a session that ran nothing in this Home's life, a socket not yet
attached, a client whose socket has gone, which shows nothing at work until the Home says it again):
it is never called working. A notice without `acting` is an older Home's place notice, sent only as
work moved, and reads as at work, as it did there. On that rule the Now row (`connectedAgentsNow`)
says working, needs you, or quiet ("Last in Helium · Last active 3:42 PM"); a task's page says the
agent is working or idle, with Stop while its session is open; and its row in Tasks is working or
`idle`, which keeps its place among tasks under way. A quiet session keeps its Stop on its task and
its agent's page. The Mac's window chip uses the same window (`OverlayModel.holdAfterWork`).

**What a connected agent did through its other tools** (tasks, `opensteer_command`, `discover`,
`opensteer_state`, plugins, and direct work before its task is known) is witnessed at the MCP
gateway by `ConnectedAgentActivityTracker` (`apps/host/src/mcp/connected-agent-activity.ts`), in
this process's memory only. It says only what the gateway saw:

- An item is in flight exactly while one of its calls runs. Each call holds its own share, so
  calls that share an item (two `opensteer_task_create` without a task, two `browser_use`) end
  independently, and a call refined by its result (the task it made or worked in) moves only its
  own share.
- The moment a call returns its words are past tense, for what it came to: done ("Started …"),
  asked the person ("Asked to …", a pending Request), or not done ("Tried to …": it threw, was
  refused, declined, failed or its outcome is unknown). There is no window in which a returned
  call is still called running.
- A task is named by the title the Home stored for it, never by a title the agent proposed.
- A settled item stays for `agentRecentActivityWindowMs` (5 minutes); at most 12 per connection,
  the oldest settled first. Disconnect and expiry clear the connection at once, and a call
  admitted just before the Disconnect committed is not shown afterwards.

It goes to the Home's owner alone, as the `host.connected-agent-activity` frame (each notice the
connection's whole recent activity, at most one per connection every 250 ms, so a burst of calls
sends a bounded few), and again as each of their sockets attaches; never to a notifications-only
socket, and never to an agent. Frames carry tool names, short summaries and where to go, never
arguments, results or page content. A client whose socket goes drops the calls it was told were
in flight (it does not know how they ended) and keeps what had returned until the next socket is
told again.

**The sidebar's Connected agents section** (`connectedAgentsSidebar`,
`packages/client/src/host/connected-agents-now.ts`; web `connected-agents-now.tsx`, phone
`apps/mobile/src/sidebar/connected-agents-section.tsx`) groups by connection: rows that need the
person (Review, Stop), sessions at work (Watch, Stop), then witnessed activity (opens its task,
or on the web the agent's page; no Stop, since none of it is a session to stop). Only what runs now
or waits on the person is called live or active, and only those rows count as places in the
headline; a returned call is "Recent". Two connections of one agent are told apart by when each
connected. The phone lists every open session itself, quiet ones included, and an activity row
about a task one of them already stands for is not listed again; a row with nothing to open is
not a button.

### The guarantees

1. **One door.** Direct work enters only through `run()`. A handler that acts without it is a bug.
2. **The witness.** An operation is admitted under a grant revision, an effective mode and a
   target generation. At hand-off, a changed revision, mode, target generation or target grant
   sends it back for a fresh decision. While it runs, the tool re-checks the revision and mode
   before each command it sends to a device. For
   `browser_connect`, every CDP command, every frame from the browser and a timer once a second
   re-check the same facts; any change closes the socket.
3. **Held when the mode says so.** A read runs in any mode. An effect runs at once in Full
   access. Below Full access the person is asked. The person sees a page
   title or an app's own name as a labelled plain line ("The app calls itself: …").
4. **The answer applies only to what the person saw.** The Request shows the exact script or
   calls; a script longer than a Request's plain text can show in full (18,956 characters, which
   leaves room for the Home's own first lines, so that an older app shows all of it too) is
   refused before it is admitted. The decision ("Allow once" or "Don't allow") is written with a compare-and-set on the
   reviewed revision, mode, target, target generation and Request.
5. **A repeat never happens twice.** The stored operation is looked up by caller and operation key
   or `operationId`, and its argument digest is compared, before target discovery and before a
   session is made. A finished repeat returns the stored receipt. A one-use `browser_connect`
   endpoint is never issued twice. This holds across idle and a Home restart.
6. **Unknown is never guessed.** An effect whose reply was lost, or that Stop, Disconnect or a
   narrowed grant cut off after hand-off, is recorded `unknown`, never failed or completed, and is
   never retried by the Home. What the Home knows is not unknown: a browser command whose answer
   arrived over its limit ran, so it fails with the answer's size and the limit; lost contact
   stays unknown. A Home that restarts settles handed-off operations as `unknown`. The
   person sees **Uncertain**.
7. **`pending` is continued, not polled.** A call waits up to 25 seconds for the person, then
   returns `{ status: "pending", taskId, operationId, requestId, next }`. The agent continues by
   calling the same tool with the same arguments and that `operationId`. An open Request ends on
   its own age (24 hours) and refuses its operation in the same transaction. A real change to the
   grant or mode closes the Requests it made unanswerable.
8. **What a refusal carries.** `{ error: { code, message, next }, taskId, operationId, status }`.
   The codes a connected agent acts on: `declined_by_person` (do not retry that action),
   `stopped_by_person` (stop that task and ask before starting again), `access_changed` (the grant,
   mode or connection changed during the work), `not_found`,
   `computer_stopped`, `computer_asleep`, `computer_offline`, `unavailable` (something its grant
   holds that its device cannot serve now, such as a macOS permission the person has not given
   there: the message is the device's reason and `next` says the move is the person's, on that
   device), and `access_denied` for any other refusal. Each refusal of one operation is that
   operation's own reason, never another operation's of the same app.
9. **An ending carries its cause.** Where the Home knows why work ended without a confirmed
   outcome (the person's Stop or Disconnect, an expiry, a narrowed grant, a tab the person
   closed), the operation records it (`agent_operations.ending`, words in
   `packages/core/src/agent-operation-endings.ts`) and both the agent's result and the person's
   activity say it; "lost contact" is said only when nothing else is known. A refusal's cause is
   its decision: a browser that was not ready reads as nothing sent, not as access that changed.
   Once a session's authority has ended or changed, a call's answer is its receipt, never its
   content: the operation's true status (completed, failed, unknown, refused), its `taskId` and
   `operationId`, and the Home's own words for why the content is not there (no script output,
   result body, diagnostics or target names); a call with no operation (a read, a wait,
   `discover`) gets the Home's words alone, at once. The words follow what happened to the
   connection, as read from its standing: the person disconnected it, it expired, or it still
   stands with its grant or mode changed either way ("The person changed this agent's access.",
   `access_changed`, "Call again; it now answers under the changed access."). Work the change stops
   returns its own ending within a short grace. A replay by `operationId` or by its key returns
   nothing of its row unless the connection may still reach the row's target under its grant now;
   outside it, it reads exactly as an operation that does not exist. The evidence a Disconnect
   reads (`terminal_evidence_at`, `contact_lost_at`) does not change.

A connected agent's operations appear in its task's **activity** (`threads.activity`,
`connections.activity`). They are not transcript items: `packages/protocol/src/transcript.ts` has
no operation variant, by design.

For the agent builder's view of this contract, see [connecting-an-agent.md](connecting-an-agent.md).

## How Opensteer starts engines

Every Opensteer Run starts its engine inside Opensteer's bounded runtime contract: only Opensteer's
MCP server(s), allowlisted engine features, and Opensteer's own instructions, skills, plugins, and
approval enforcement. Engines never load ambient CLI MCP servers, provider cloud connectors
(`codex_apps`, `claude.ai` connectors), ambient hooks, `notify` commands, auto-memory, workflows,
or competing engine-owned browser/computer-use surfaces. Third-party integrations live in one place
— Opensteer Plugins — so every engine behaves identically and cannot loop back into Opensteer
through a connected agent. Outside Opensteer (Codex desktop/TUI, Claude CLI, ChatGPT, Claude.ai),
the person's own engine configuration stays untouched and connects to Opensteer one-directionally
as a connected agent.

For connected agents and `"me"` chats, authority is enforced by the connection's access mode ceiling
and grant scope (`everything` vs `selected`) at admission and dispatch — not by permanently tainting
the task or refusing engines. Every engine runs every task that carries personal context, and
provider sessions stay live across owner and connected-agent turns instead of rotating.

`runContextLineage` (`packages/database/src/run-personal-context.ts`) decides `personalContext`
across the task's ancestry, excluding inputs that were cancelled before any Run started
(`run-ended-before-start`). When `personalContext` narrows (`true -> false`, e.g. an `"anyone"`
chat where other people besides the owner can speak), the provider session rotates so a
non-personal Run never resumes a native conversation made with personal context.
`isolateEngineHome` (`packages/harness/src/engine-configuration.ts`) decides whether the engine
must also isolate its process home (`!personalContext`).

When `isolateEngineHome` is true, the Run additionally isolates engine home and `$HOME` paths so
untrusted senders cannot read personal files or invoke credential commands from the person's home.
If an engine cannot start with an isolated home, `assertEngineMayRun`, in the same file, refuses it
before any process starts, with code `forbidden` and two audiences (`EngineUnavailableForTaskError`):
external callers and chat replies read only the neutral sentence `"This engine is not available for
this task."`, while the person on their own screens reads `ownerMessage` with the exact reason.
Background text (task naming and Auto-mode review) always runs with an isolated home on every
engine, using the Opensteer-owned home on Codex (refusing as unavailable when no file login is
present or the active provider runs a credential program) and the others'-tasks folder on Pi
(refusing as unavailable when `models.json` or `auth.json` contains a `"!"` shell command).

- **Claude Code** runs both. On every Run it loads no ambient settings sources, no auto-memory, no
  user plugins, no `claude.ai` connectors, no ambient hooks, only Opensteer's MCP server
  (`strictMcpConfig: true`), no unmanaged tools (`WebSearch`, `WebFetch`), and gates shell commands
  through Opensteer's `PreToolUse` hook in Supervised and Auto-accept edits
  (`packages/harness-claude/src/own-configuration.engine.test.ts`).
- **Antigravity** runs both. Every profile starts from an isolated Runner-owned `GEMINI_HOME`
  (keeping credentials, hooks, and MCP isolated from `~/.gemini`). When `isolateEngineHome` is true,
  `HOME`, `CLOUDSDK_CONFIG`, `XDG_CONFIG_HOME`, and `XDG_DATA_HOME` are also isolated inside a
  private stripped home and the workspace has no Agent home files.
- **OpenCode** runs both. It starts with a per-session configuration home Opensteer writes and with
  project configuration and Claude Code's prompt and skills switched off.
- **Pi** runs all personal-context tasks, and runs isolated-home tasks when its `models.json` and
  `auth.json` contain no `"!"`-prefixed shell command values (or on an isolated profile). Every Run
  disables Pi extensions, skills, prompt templates, context files, and ambient `SYSTEM.md`
  (`--system-prompt ""`), and whenever `models.json`/`auth.json` carry no `"!"` shell commands, Pi
  runs from an Opensteer-owned agent folder linking only `auth.json` and `models.json` (keeping
  ambient `settings.json` / `shellCommandPrefix` out of personal Runs too;
  `packages/harness-pi/src/own-configuration.engine.test.ts`).
- **Codex** runs all personal-context tasks (including keyring sign-ins), and runs isolated-home
  tasks when the person's sign-in is in `auth.json` or on an isolated profile. On every Run, Codex
  starts under Opensteer's full feature allowlist (`codexApprovedFeatures`, keeping `apps`,
  `browser_use`, `computer_use`, `plugins`, and `daemon_auto_start` off), clears `notify=[]` and
  `developer_instructions=""`, disables `web_search`, `update_plan`, bundled/user skills, and every
  ambient MCP server, sets `project_doc_max_bytes = 0`, and fails closed if any unmanaged MCP
  server appears (`packages/harness-codex/src/own-configuration.engine.test.ts`). When an ambient
  profile has a file login (`auth.json`), personal Runs execute in an Opensteer-owned
  `codex-personal-home` linking `auth.json`, `sessions`, and `archived_sessions` (so existing
  rollouts resume while keeping `~/.codex/rules/`, `~/.codex/agents/`, and `~/.codex/AGENTS.md`
  out); when `isolateEngineHome` is true (`"anyone"` chats), Codex uses `codex-others-home` linking
  only `auth.json` and reach-the-model settings (never the person's `sessions`).
- **Cursor**, **Grok** and **Muse Code** run all personal-context tasks (including connected agents,
  `"me"` chats, and automations), and are refused only when `isolateEngineHome` is true (`"anyone"`
  chats) where they cannot start without reading the person's own settings.

Every task's engine gets the person's proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`,
`NO_PROXY` and their lowercase spellings) and certificate variables (`NODE_EXTRA_CA_CERTS`,
`SSL_CERT_FILE`, `SSL_CERT_DIR`) from their login shell. The Home's launch environment excludes
these login-shell variables. A task's commands run as the person and can read the engine's
environment, including passwords in proxy addresses. Opensteer removes proxy usernames and
passwords from its own records when it writes errors and diagnostics from every engine,
recorded Run failures, Runner log lines, Runner command rejections and inspection details, and
the desktop supervisor's child logs and status details
(`redactNetworkCredentials`, `packages/shared/src/safeMessage.ts`).

Opensteer's task mode is always authoritative: Claude Code runs with Opensteer's permission mode
and `PreToolUse` approval guard in Supervised and Auto-accept edits; Codex runs with Opensteer's
approval policy and sandbox on every turn and disables ambient MCP servers and rules; Opensteer's
own tools are decided by the Home from the task's mode, not by the engine.

## Where a task runs

A task runs on its own environment's computer: `threads.environment_id` names an execution
environment whose Runner is that computer. It is set when the task is created and never changes;
the task's Runs, automations and commands carry the same environment, and the dispatcher routes by
it. The Home's own computer is the default.

1. **One predicate.** `executionEnvironmentAdmitted` in `packages/database/src/resource-access.ts`
   says whether the person's execution may use an environment: the person owns the Home and is
   enabled, and the environment's Runner is not revoked, holds `agents`, and is theirs (a Runner
   they own, or the Home's own `main` Runner). Task creation (`prepareThreadInsertion`), execution
   authority and the environment, engine account and browser session stores all call it. A Run's
   commands and events are fenced separately to the Runner, boot and binding generation it is
   bound to (`executionBindingHolds`).
2. **Which computers.** Every computer the person connects is enrolled with `agents`
   (`personalComputerGrant` in `packages/database/src/runner-store.ts`): a Mac that serves the
   Home as a device and a Linux server added from Add a device both run tasks. Phones do not.
3. **The switch.** Each computer has a **Run tasks** switch (`MachineAccessPolicy.agents`, read as
   on when absent by `deviceAccess` in `packages/protocol/src/shell.ts`). Off, a new task or
   delegation there is refused (`agentsOffMessage`), and a Run or an automation's program
   (`trigger.execute`) queued there is held, not failed, until it is on again
   (`environmentAgentsOff`, read at task creation and at the dispatcher's listing and claim). A
   watch there stays wanted but is not sent to its Runner (`reconcileWatchesForRunner`); turning
   the switch on or off reconciles that computer's watches and wakes the dispatcher. On the
   Home's own computer it is fixed on.
4. **Where a Run works.** `run.execute`, `trigger.execute` and watch reconcile carry a `workspace`
   (`RunWorkspaceSchema`, `packages/protocol/src/runner.ts`), chosen by comparing the executing
   Runner with the Agent home's computer (`runWorkspaceOn`):
   - `agent-home`: the Run works in Agent home, and its Runner reads AGENTS.md itself.
   - `away`: the Run works in `<runner data dir>/workspace`, one owner-only folder the Runner
     creates on first use and keeps, so its path is the same for every Run and an engine keyed by
     its working folder finds its sessions again (`AgentHomeManager`,
     `apps/runner/src/folders/agent-home.ts`). With personal context the Host asks the Home's
     Runner to read AGENTS.md as a Run on the Home reads it (`host.home-files.instructions`) and
     sends the text. A Home that does not answer leaves the Run to be retried, never started
     without it; an AGENTS.md that read refuses fails the Run, as it would on the Home. Without
     personal context nothing is read and the Run works in a temporary folder of its own.

   An away Run writes no Agent home file to that computer. Its engine's own session store there
   keeps the conversation, and the instructions file OpenCode and Pi are given is removed when the
   session stops or closes, not after a crash. Agent home stays on the Home's own computer and is
   reached over the existing SSH: migration `0143_tasks_on_every_computer` opens
   the Home's own computer to the person's own Runs (owner reach, commands and forwarding, Agent
   home shared read-write), and the Run's computers note marks it (`home`, `agentHomePath`).
   Memory passes, background text, connected agents' direct sessions, published apps, and saved
   logins and cards stay on the Home's own computer.

5. **Connected agents.** A connected agent's lineage holds the Home's own computer with what a
   task needs. A task on another computer runs commands there, so its lineage holds that computer
   only where it holds what a shell there needs: `everything` (never a chat anyone may speak in),
   or a selected grant naming that computer's live device whole. A selected grant never holds a
   shell on the Home's own computer (`grantAsHeld` is unchanged). The one definition is
   `lineageHoldsComputer`: the door asks it through `admitExecutionComputer` for `thread.create`
   and, for a selected grant, for a command that starts or steers work in a task there; the
   standing read asks it again, in the same statement, wherever that work is later admitted (a
   Run's claim and hand-off, a steer, the task's tool calls, an automation's anchor); and the
   Disconnect set takes in work on a computer the grant no longer holds. Not held reads as
   `not_found`.
6. **Live facts and the choice.** Each Runner samples memory, CPU and power
   (`apps/runner/src/machine-facts.ts`) and sends them on its heartbeat
   (`RunnerMachineFactsSchema`). The Host keeps them in memory only, with the Runs it has that
   computer executing, and shows them in the per-Run computers note, `computer_list` and
   `machines.list`. The person picks the computer in the new task composer when more than one can
   run tasks; a task shows its computer and does not change it. A task whose computer was removed
   can never run again: a message to it is recorded, not sent, with `computer-removed`, and every
   app says "This task’s computer was removed, so this task can’t run again." where its composer
   was (`taskComputerRemovedSentence`). An agent may pass `computerId` to
   `opensteer_task_delegate` or `opensteer_task_create` (omitted: the caller's own task's
   computer, or for a connection the Home's own). Nothing else chooses. `computer_list` and, for
   a connection, `opensteer_state` (`devices`: a device's `id` is its `computerId`) say
   `canRunTasks` by the rule naming it is answered by (`environmentsTakingTasks`,
   `apps/host/src/mcp/computers-taking-tasks.ts`): the computer is admitted for the caller
   (`admittedExecutionComputers`, over `lineageHoldsComputer`), its switch is on, and it is
   connected. A selected grant is told it only of a device it holds whole. A permanent computer
   that is offline stays listed with `canRunTasks: false`; an agent naming it while it is offline
   is told it is not connected now.
7. **No Run count.** Nothing limits how many Runs a computer runs at once, and no Run waits for
   another to end (migration `0144_runs_without_a_count_contract`). What bounds them: one Run per
   task; a heartbeat reports at most 1,000 active Runs; Run starts in flight, until their Runner
   accepts them, are bounded Host-wide (`OPENSTEER_MAX_CONCURRENT_DISPATCHES`) and to four per
   environment (`maxStartsInFlightPerEnvironment`); on Linux each Run's process tree starts at
   `oom_score_adj` 1000 (`apps/runner/src/runtime/execution-containment.ts`), so the kernel ends a
   Run before the Host or PostgreSQL (-500 in `deploy/home/compose.yaml`); and a Runner retires
   its idle warm engines when memory runs short.
8. **Temporary computers.** `runner.enrollment.createLocal` with `ephemeral: true` (migration
   `0145_temporary_computers`) enrolls a computer that exists only while it is connected. Once its
   Runner has been gone for 10 minutes, the Home removes it through the ordinary device removal
   (`TemporaryComputers`, `apps/host/src/runtime/temporary-computers.ts`): its Runs fail as that
   removal fails them and its identity is refused if it returns. The removal names the connection
   generation it last saw, so a Runner that came back in the meantime refuses it
   (`temporary-computer-returned`). It writes a `security_audit` row, `device.expired`. While it
   is gone and waiting out those 10 minutes it takes no new task: naming it in `computerId` is
   answered "That computer is not available", and the composer lists it with its state but does
   not aim a new task at it.

### What each part is, in the code

- **What runs the agent loop** is the harness driver interface (`HarnessDriver`, `HarnessAdapter`
  in `packages/harness/src/types.ts`).
- **How an engine gets its sign-in** is the engine account's source and state kind, resolved by
  `prepareHarnessProviderState` (`apps/runner/src/harness/harness-provider-state.ts`). Engine
  accounts belong to an environment, so each computer has its own.
- **How a Run gets its files and context** is the `RunWorkspace` union.
- **Who picks the computer** is the task's environment, set by the person's picker or an agent's
  `computerId`.
- **Where a computer comes from** is enrollment, permanent or temporary.

## Stop and Disconnect

### Stop on a task or a tab

Stop interrupts that Run, or ends that agent session with everything it has in flight. A
connected agent's next call naming the task is refused with `stopped_by_person`; its next call
without a `taskId` is refused once with the same notice, then may start a new session.

A confirmed Stop proves that the engine and every process of it that this device can attribute to
the task have ended. If the device cannot complete a clean process scan, Stop stays unconfirmed
and holds the task. A program an agent asked the system to start outside its own process tree —
such as an app opened through the system, a launch agent, a container, or work on a remote
machine — is not ended by Stop and is not part of that proof.

### Disconnect

Disconnect revokes the connection in one transaction (`AgentConnectionStore.revoke`). It locks the
connection row, and every admission that hands work off holds the same row, so nothing new is
admitted once it commits. Then one worker converges over one set
of attempts (`packages/database/src/connection-disconnect.ts`, driven by
`OpensteerStore.driveConnectionCleanups`). The set holds everything in the connection's lineage:
Runs and their handed-off generations, automation occurrences and their attempts, Watch
activations, queued inputs, Requests, the phone alerts for its Requests and its Runs' replies
and failures, steering commands,
active automations (paused), agent sessions and operations, plugin executions, standard CDP
connections, shared Chrome tabs, and the shells its Runs opened on other computers.
Display streams are opened only by a person's own session (`computer-use-display-routes.ts` ->
`DisplayStreamHub.attachViewer` for control, a `display` subscription on the media link for a Mac
window's picture), so they are not in any connection's Disconnect set.

**Nothing leaves the Home before it is in the set.** A Run is recorded before its frame is built;
a CDP attempt before the attach ticket goes to the browser runtime; a plugin execution before the
call reaches the plugin engine; a shell before its open frame goes to the target computer, bound
to that computer's exact shell stream; a phone alert in the statement that checks, after
every other wait, that the connection is live and (for a Request) the Request still pending. Each is
recorded while holding the connection row the revoke locks, so a revoke that committed first
refuses it and nothing is sent. The one-use `browser_connect` address an agent receives is not a
handoff: it does nothing until redeemed, and redemption checks authority again and writes the
attempt first. The worker stops each attempt through its own stop command and accepts only an answer for
that exact attempt, generation, Runner and Runner boot.

What the person sees follows evidence:

- **Stopping…** from the moment the transaction commits until every attempt has an end.
- **Disconnected** (state `stopped`) only when every attempt never left the Home or reported its
  end. An attempt whose Runner lost contact, or restarted on another boot, is recorded as contact
  lost; it counts as ended, and the connection shows **Check its last action**.
- With no answer and no contact loss, the connection stays Stopping. There is no timeout, and it
  cannot be removed until it settles.

A shell ends on its target's close receipt on the stream it was opened on (a receipt on any other
stream proves nothing), or with contact lost when that stream, the target's Runner boot or this
Home's process is gone. A phone alert ends when the Opensteer account acknowledges it, when it is
known never to have reached the account, or as unknown when the acknowledgement was lost; it is
never sent again after that. Sending the same alert again after a lost acknowledgement, before
then, completes the same attempt rather than making a second one: the account keeps one
publication per notification id and answers a repeat from it, and the repeat passes the same
check first. An alert already on the phone cannot be taken back: it stays until the person
dismisses it, and opening it shows the question no longer waiting.

Expiry, a narrowed grant and a lowered mode go through the same worker. The person's other work is untouched. Disconnect does not close tabs.
A narrowing that removes a covering resource moves the floor like any other: everything admitted
under it is in the set, and an agent session is stopped when a target it used is no longer held
by the grant as the Home holds it (a profile still covered, or named, keeps it).

### Stop everything on this Mac

A boot mode of the Mac's Runners, not a flag the Home has to honour.

1. The desktop app saves the choice to a local file first (`apps/desktop/src/app/local-stop.ts`).
   A file it cannot read means stopped.
2. It restarts the Home's own Runner and each device Runner with the saved time, so it stops the
   tasks running on this Mac for every Home it serves. A Runner booted that way refuses agent
   work: agent shells, agent browser attaches and CDP, computer use, messaging. The person's own tabs, frames and owner views still work.
3. It shows a confirmed Stop time only after each old Runner exited, the desktop proved its
   processes are gone (`apps/runner/src/runtime/execution-containment.ts`), and each new Runner
   reported that earlier boots are contained. Otherwise it says "Couldn't confirm everything
   stopped". That confirmation proves the Runners, their engines, and every process of them that
   this Mac can attribute to their work have ended; a program an agent asked the system to start
   outside its own process tree is not ended by Stop and is not part of the proof.

It needs no Home to be reachable. The Home learns of it from the Runner's signed hello and also
refuses to start work on a stopped Runner. An owner view open during the restart ends with
`device-restarting`; the web and phone viewers reopen it by themselves ("Reconnecting…", within
15 seconds). Quit and background updates use the same shutdown proof.
`apps/host/src/agents/runner-reattach.integration.test.ts` exercises this with a real Runner, an
engine whose child ignores SIGTERM, a live shell and an owner view.

## What a connected agent can drive

### The browser

Two ways onto the same granted profile, both direct operations:

- **`browser_use`** runs one script (up to 18,956 characters) in a QuickJS sandbox in the Host,
  with the same page API the person's own agents use (`apps/runner/browser-harness/page.mjs`).
  `help()` prints the API. `newPage` and `page.close()` work only in the profile the operation was
  approved for.
- **`browser_connect`** returns a standard CDP endpoint on the Home (`/v1/browser/connect/<ticket>`,
  `wss:` on an HTTPS Home) for stock Playwright `connectOverCDP()` or Puppeteer. The ticket is
  random, stored only as a digest, used once and valid for a minute. It is bound to the session,
  profile, runtime, grant revision, mode and task. The OAuth token is never in the address. One
  approval covers one interval of up to 10 minutes. The Request says what that is: the agent
  controls its own pages and can reach every cookie and signed-in site in the profile.

The connection is confined (`packages/browser-core/src/portable-session-cdp-router.ts`):

- **It sees only the agent's own pages:** the tab it was issued, pages it creates, and their
  popups. The person's tabs and another agent's tabs in the same profile are not listed and cannot
  be attached to, by target id, by auto-attach or through an opener.
- **Every page it creates is an open tab of its task**, so the person can watch it. A page the
  Home cannot record is closed. Closing an agent's tab really closes the page.
- Browser-wide commands are refused. `context.newCDPSession(page)` works as an alias of the
  confined root.
- A runtime that does not report lineage support refuses a connected agent's `browser_connect`
  (update Opensteer on that device; `browser_use` still works).
- It closes on Stop, Disconnect, expiry, a lowered mode or any grant change.

**The Home's authority is out of an agent's reach.** The Home's addresses (its canonical origin,
its current remote route, loopback on the ports the Host listens on, and every name under a
networked Home's app host suffix; `ThisHomeAddressSet` in `@opensteer/shared/homeAddress`) are
held by the Host in memory
(`apps/host/src/browser/home-addresses.ts`) and reach each browser as plain state: in the attach
ticket, before its first page loads, and as `home.addresses` when the route changes.

- **A browser the Home owns** (the Mac's Electron profiles, a Runner's browser, the pool's) loads
  none of them, for anyone: every request to one, from a page, popup, frame, redirect hop, worker
  or service worker, the person's or an agent's, is refused at the lowest layer each has (Electron's
  session `onBeforeRequest`; one browser-level `Fetch` rule over the Home's own hosts and ports in
  the Chromium runtime), and a refused page says where the Home opens instead. Nobody signs in to
  the Home there, so its session cookie never exists in those profiles (a profile from before
  loses it once at start). There is nothing to mark, hold or filter.
- **A Chrome tab the person shares** is the one place the Home's real cookie lives: from attach to
  detach the extension blocks the tab's requests to the Home's addresses, does not attach a tab
  or popup on one, and lets the tab go when the person takes it there; the Host refuses that tab's
  cookie writes, deletes and clears that reach the Home's cookies, and drops them from its cookie
  reads, by the Home's addresses (`chrome-tab-backend.ts`). For a Home on this computer's loopback,
  where every local site shares the host, the Home's session cookie leaves that Chrome profile
  while any attachment lives and cannot come back (its Set-Cookie is dropped); for an HTTPS Home it
  is `__Host-` and `SameSite=Lax`, which no other site's request carries.
- **The Home itself** answers a request authenticated by its cookie only from its own page: an
  Origin, when sent, is the Home's own, and Sec-Fetch-Site is `same-origin` or `none`, for a read
  as for a change and on every cookie socket (`HostAuthenticator`). A request that sends neither is
  answered only at the Mac's loopback address (an older Safari, never given an app address there):
  an app is same-site with its Home and the cookie is `SameSite=Lax`. No response of the Home
  renders inside a frame (`frame-ancestors 'none'`, `X-Frame-Options: DENY`), except an app the
  Home frames itself.
- **An app** never runs on the signed-in Home's origin: each has one of its own, `<appkey>.localhost`
  beside a Mac Home, a Connect route's app host, or `https://<appkey>.<suffix>` on a networked Home
  told `OPENSTEER_HOME_APP_HOST_SUFFIX`, on an apps domain that is a site apart from every Home's
  (served by the Home; its proxy asks `/internal/app-certificate` on the loopback listener before it
  obtains a name's certificate). The gateway answers everything under the suffix and nothing else
  reaches the Home's routes there; the Connect edge's header counts only on a Mac Home. A one-use
  ticket, spent by a 303 that takes it out of the address, grants only the app's own `__Host-`,
  `Partitioned` cookie, which a frame of the Home's page keeps; where a browser keeps none, the view
  settles to its retry and offers the app as a page of its own with a fresh ticket. Every cookie
  that takes part in issuing a Home session is `__Host-` over HTTPS, so no app can plant or shadow
  one. A browser the Home owns opens an app only in its app view (a `kind: "app"` tab), never as an
  ordinary page.
  A command a Run's relay sends to a session's root that needs a page names a page session: nothing
  falls back to whatever page a browser would pick. A dev server on another loopback port is not this
  Home. What this costs, by decision: nobody, the person included, opens the Home's own web pages in a
  browser the Home owns (they open in the Opensteer app or the person's own browser), and a loopback
  Home's page in Chrome is signed out while an agent is attached to a tab of that profile.

**Sharing an app.** Who other than the person may open an app is its access list, one table in
the Home (`app_access`): one row per entry, today only a link, with who granted it as the command
ledger records a sender, an optional end, and when it was revoked and last used. An app with no
live entry is private, the default. The one decision is `admitAppVisitor` in
`packages/database/src/resource-access.ts`, one statement: the entry is a kind the Home knows,
that app's, not revoked, not expired; the app is published, not being deleted, its owner not
disabled, and its current version is a page (a server app is a program on the person's computer
and stays closed to visitors until server apps run contained). It answers the page version it
decided, and a visitor is served exactly that version or refused: nothing reads the app again
after it. Nothing else decides it.

- **The link** is the app's address plus `?opensteer-share=<accessId>.<mac>`, a signed reference
  to its row under its own label of the app-origin signing key. Nothing secret is stored: the
  person can copy the same link again, revoking its row ends it, and the Home's proxy redacts it
  from its logs as it does the ticket. Only a Home with an app host suffix has links; one without
  refuses to share. The link exists in two places only: the person's own reads of the app, and
  their screen. No command's result holds it, so no transcript, Request or message does; an
  agent's grant answers that the app is shared and that the person copies the link from its
  Share control.
- **Entry** is the owner's entry code: a GET only, a parameter spelled exactly and once in the raw
  query (so whatever enters is what the proxy redacts), a 303 to the app's own address without it,
  and a cookie for that address alone. A link is not spent, and its use is recorded where it is
  decided. A request that already holds a cookie that admits it (the owner's) keeps it: the link
  only sends it on. The visitor's cookie names its entry, which the decision reads on every request
  and every 30 s on a stream; ending an entry ends its visitors' open responses at once, and
  nobody else's. A refused visitor gets exactly what one the gateway never saw gets.
- **A visitor** is never a user of the Home: no session, no route but the app's own page, no
  other app; the page is served as its owner's, in the light theme. Publishing a server version
  makes the app private, as "make private" does. The phone shows no share control yet.
- **Sharing is a change to the Home**: `app.access.grant` and `app.access.revoke` through the one
  door, for the person and every agent alike. Granting widens who sees the person's data and
  outlives a connection's Disconnect, so below Full access, and for a connection, the person is
  asked; revoking only takes away. An agent's list of apps says only whether one is shared.

Through the browser, in `browser_use`, `browser_connect` or a Run in its lineage, a connected agent
sends only the CDP methods a standard client may, reads a shared Chrome tab's own cookies only, and
cannot read the clipboard or change a browser permission. A page any agent works in can replace what
is on the clipboard, through `document.execCommand('copy')` under the agent's gesture (and, for your
own agents, the copy chord): Blink allows that write on user activation alone, and Electron offers no
per-tab control over it, so it cannot be limited to the tab the person is using without a change in
Electron or Chromium. On a Mac that is the Mac's clipboard; on a Linux Home or a Cloud Computer it is
that browser's own clipboard (where `navigator.clipboard.writeText` writes it too), and no
person's clipboard is there. No agent can read the clipboard through a page: `navigator.clipboard`
reads and writes are refused to every page of the Mac's browser, reads are refused to every page of
a Linux Home's, and no agent can grant a clipboard permission.

See [browser-sessions.md](browser-sessions.md).

Pages are separated by lineage; signed-in state is not. The isolation boundary for cookies and
sign-ins is the browser profile. A connected agent works only in profiles granted to it, never in
Guest. Two agents granted the same profile share its signed-in state.

On a Linux Home or a Cloud Computer, tabs nobody is using sleep, and wake with their state while
the browser keeps running, which makes it unlikely that a Home with many tabs on a small machine
runs out of memory (not impossible: when every tab is in use, a new tab still opens, and a storm of
pages that a page opens can outrun sleeping, so background tabs can then be lost to the system). A sleeping tab is discarded in Chromium (freeing its renderer while keeping its tab
state, driven by container working set or host memory pressure with 70%/60% hysteresis, also
checked before each new page opens) and named, only while it sleeps, through a minimal internal
helper extension that is never visible to tab lists, session CDP or connected agents; it is removed
with confirmation and bounded retries when the tab closes or its session ends. When the browser
itself restarts (a Home update, a crash, a cold start), each tab reopens at its address: what was
typed and not sent, its scroll position and its back history are not kept across that restart;
sign-ins are kept, since they live in the profile, except that a sign-in made in the last half
minute before the browser is killed may not be (Chromium writes its cookies to disk on its own
timer). The launcher deletes the last session's
records in the profile directory it owns before launch, and refuses a launch that finds a page. On a
Cloud Computer the browser pool keeps the exact state through idle time, so a restart is the rare
case there.

**Chrome tabs the person shares.** The companion extension, listed as "Opensteer tab sharing",
shares tabs from the person's own Chrome (a `chrome-tabs` grant). The agent finds them with
`discover` and works in them through `browser_use` or `browser_connect`. Stop, Disconnect and a
narrowed grant detach them; ending the share makes the tab not found. The extension replays its
detach receipts until the Home acknowledges them.

### Apps and phones

`computer_use` runs a script against one granted Mac app or phone screen; the target named in the
call is already bound (`await target`). `readOnly: true` observes without a Request and never
launches a closed app. The approval witness is the approval's revision and the exact driver
(Runner, role, generation), re-checked before running. An iPhone screen is driven through a Mac;
an Android Agent Phone is its own device. A Mac's sleep notice ends a connected agent's
computer-use scripts with `device-asleep`.

### Plugins

A connected agent's discovery calls serve published declarations only, never the plugin's live
code. Anything that runs plugin code with the linked account (`plugin_call`, `plugin_execute`,
`plugin_resume`) is one operation through the pipeline, with the plugin version as the target
generation. A read-only grant allows only read-only tools.

### Asking the person, saved logins and cards

- **`ask_person`** asks a Run's person one or more questions with optional choices (allowing typed
  answers unless `custom: false` is set alongside choices; a connected agent's `ask_person` keeps
  choices only with `custom: false`). It always asks the person, whatever the mode. The person
  enters passwords and codes in the page, never in the answer.
- **`saved_login_request`** and **`card_request`** name a live tab in a granted profile on the
  site. The person picks and approves; the agent receives a reference (`loginRef`, `cardRef`),
  bound to its session, browser, profile, tab and site. The fill is
  `page.cdp("Opensteer.fillLogin", { loginRef, field })` (or `Opensteer.fillCard`) inside a
  `browser_use` script.
- **Unified asks and "The Call Asks".** Unmet device prerequisites on `computer_use` (asleep
  device, off switch, missing OS permission, or outdated device) and Home-level AI auth/usage-limit
  stops raise one coalesced Request carrying a typed `RequestSettlement` (`requests.settlement`)
  and, for Home-originated asks, `requests.originating_home_key` (`packages/core/src/requests.ts`,
  `apps/host/src/devices/device-ask-reconciler.ts`). Devices judge OS permissions live at the moment
  of use, report signed `DeviceFacts` (`devices.facts`, `devices.asleep_since`), and display active
  device asks on the target Mac via `host.device.ask` -> `DeviceAskPanel` (`/device-ask`) so asks
  auto-settle as soon as every need is met. A failed `computer_use` call is auto-retried only when
  zero prior actions in the script ran (`performed` empty and no earlier mutation completed).

What is promised, from [passwords.md](passwords.md): tool results never carry a saved value, and an
agent cannot open the vault. Opensteer fills the value into the page and does not return it. After
the fill, the page and an agent working in that page can read what is on it. A card needs fresh
approval for one merchant site each time, with one 30-minute deadline for approval and fill. The
approval protects which login or card is released, to which site, each time.

Where fills work: only in the browser of the person's own Mac that hosts the Home. The standard
CDP endpoint refuses both fill commands. A Home whose own computer has no Passwords broker (an
Opensteer Cloud Computer, a self-hosted Linux Home) does not list the two tools.

## Chats: Slack and iMessage

A chat is a connected agent reached through one of the person's messaging accounts: its direct
messages, or one named channel. It is an `agent_connections` row with a grant like any other
(`bridge_account_id`, `bridge_conversation_id`, `bridge_senders`), listed, edited and disconnected
in the same places (`packages/database/src/agent-connection-store.ts`, `createBridge`). Its caller
is the chat identity of whoever wrote the message: the Home resolves it for each message
(`apps/host/src/channels/bridge-caller.ts`) and every task tool asks again whether that sender may
speak, at the moment it acts (`admitBridgeSender`, `packages/database/src/bridge-admission.ts`).

Who may speak is chosen when the chat is added and never changes on that row: **me** (the one
identity linked to the person on that account, by a code the person sends from their own account;
linking another replaces it, and nothing is said in the chat), or **anyone** who can write in that
one channel, whose tasks run without the person's personal context (`lineageHasPersonalContext`).

What a chat may hold follows from who may speak, in one rule: `chatGrantShape` and
`chatGrantRefusal` (`packages/core/src/agent-grants.ts`). A chat always holds tasks; an anyone chat
holds no more than tasks and plugins, never everything. The Home refuses any other grant
(`assertBridgeGrant`) and sends the shape with each chat (`bridge.grantShape`, optional), so the
grant editors offer only what it allows and check it before they create anything.

### Three states, one function

`connectionState` (`packages/database/src/connection-liveness.ts`) answers live, waiting or ended
in the statement that reads the row. A chat has ended when it is revoked, its grant holds no tasks,
its account or channel is gone or belongs to someone else, or its Mac lost Messages or was
removed; it is waiting while its account is paused or needs attention, or its
channel is paused (`chatAccountState`). The person reads them as active, paused and ended.

| Layer                                                                        | live                                 | waiting (paused)                                                                                        | ended                                        |
| ---------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| A message arriving (`claimIngress`, `ingressWaiting`)                        | decided                              | left pending, not claimed                                                                               | decided and ignored                          |
| Deciding it, resolving its caller, the task tools                            | runs                                 | given back to pending, attempt refunded (`chatWaitingError`)                                            | ignored, nothing said                        |
| A code to link "me"                                                          | linked                               | given back, redeemed when back                                                                          | ignored                                      |
| Queued messages (`ensureQueuedRun`, `claimFollowUps`)                        | run, if their sender may still speak | kept in order                                                                                           | cancelled                                    |
| A Run (listing, claim, first check, hand-off)                                | sent                                 | held: pending and queued, not listed, no error, no timer                                                | failed                                       |
| An automation of the chat (its own lineage, `triggers.origin_connection_id`) | runs                                 | does not fire (nothing created, nothing moved); fires once, late, when back; a tick from before is held | ended with the chat                          |
| Replies and notices (`claimDelivery`, `startDeliveryAttempt`)                | sent                                 | kept, sent in order when back                                                                           | cancelled; one that may have left is unknown |
| A standard CDP attempt                                                       | opens                                | refused                                                                                                 | refused                                      |
| The list and the page                                                        | active                               | paused, with why and what becomes of messages                                                           | stopping, then stopped, with why             |

One wake brings everything back (`ChannelService #wakeHeld`: `wakeChatQueues`, then the ingress
drain): the person's resume, a successful check of the account, and the runtime reporting the
account healthy again each call it, and its commit wakes the dispatcher and the schedule loop.
"Held" is only ever read from the chat's state before anything reaches a Runner; once the send has
passed, an end the Home cannot confirm stays unknown.

### What a pause does to a message sent meanwhile

It depends on the transport, and the provider's manifest says which (`pausedMessages`,
`packages/channel-core/src/catalog.ts`); the screens say it in those words. iMessage keeps it: the
Mac's cursor in Messages history reads on from where it stopped, and a message more than an hour
old is answered that it came too late. Slack does not deliver it: Socket Mode holds nothing for a
closed connection, and nothing reads history on reconnect.

### What a memory pass reads

A memory pass reads tasks as the person's own conversations, and a chat others can speak in is not
that. So a memory worker's own task tree (a task whose lineage root is the task a memory automation
is anchored to: the pass and the workers it delegates to) sees, of tasks and of what derives from
them, only what has personal context; the rest reads exactly like what does not exist
(`readerSees`, `packages/database/src/task-reader.ts`, used by every agent-side read of a task, a
delegation, a Request or an automation). This keeps other people's words from being taken as the
person's. It is not a wall: a pass still reads the person's mail and messages, which other people
write, a task it creates for the person is an ordinary task of theirs, and its tab list may name a
task it cannot read.

### What Disconnect ends

Disconnecting a chat is the Disconnect above: its Runs, queued messages (the person's own on its
tasks included, since they take the task's lineage), automations and replies not yet sent. A reply
that may have been sent is kept as unknown and shown as "may have been sent", never sent again.
Removing a messaging account ends every chat on it.

## Automations

An automation is a script stored by the Home (`script`: text and an optional interpreter, defaulting
to the shipped Node) anchored to a task, started on a schedule, an HTTP request to its address, or
kept alive as a Watch. When it fires, the Runner runs the script directly with `OPENSTEER_EVENT` and
the `opensteer` CLI on `PATH`, acting under its anchor task's live authority
(`trigger:<occurrenceId>`, `watch:<activationId>`). Opensteer's own memory passes are two ordinary
automations.

- **Approval through the door.** Creating, changing, pausing, resuming, running now and removing are
  admitted through the one command door (`admitCommand`, `dispatchCommand`;
  `apps/host/src/mcp/handlers/triggers.ts`, `apps/host/src/triggers/trigger-routes.ts`). Creating,
  changing the script or when it runs, and running now run at once only in Full access with personal
  context on an anchor in the caller's own lineage, and otherwise open a Request showing the command
  and its script; approving a Request executes it while keeping the proposing connection's lineage
  rather than lending the person's authority. Pausing and cancelling a pending firing narrow
  authority and run now below Full access. Anything outside a caller's grant reads `not_found`, and
  a chat anyone may speak in holds no automation commands.
- **Addresses, bounds and contact loss.** A webhook address accepts any HTTP method and raw body,
  rate-limits before the database without logging requests, and is shown only to callers that may
  run the automation. One firing of an automation runs at a time (due ticks collapse; webhook
  requests queue up to 100), stored output is kept for the last 100 firings with 64 KiB tails, and
  failures never auto-pause an automation. A Home restart or lost connection never guesses a firing's
  outcome: the Runner reattaches and reports when back, and an unconfirmed firing settles as
  `unknown`, never retried.
- **Screens.** On web, desktop and mobile, the automations list and detail views show the stored
  script, recent firings and output tails, pause state with its reason and who paused it, contact
  loss, and pause/stop controls that confirm an end only with evidence.

## Where a Home runs

Every Home and every Runner trusts Node's certificate authorities plus the ones its computer
trusts (a Mac's keychains, Windows' certificate stores, a Linux container's `/etc/ssl/certs`), so
it reaches the Opensteer account through a network that inspects TLS
([opensteer-node-trust.mjs](../deploy/container/opensteer-node-trust.mjs)).
`OPENSTEER_SYSTEM_CERTIFICATES=off` where the app or the Home starts leaves Node's own list only.

### On a Mac

The Host listens on loopback. The one signed Opensteer app stays in the menu bar: closing the
window or pressing Cmd+Q hides it, and the Home, the device Runners and the native helpers keep
running. "Quit Opensteer Completely" exits. It opens at login while the Mac hosts a Home or serves
one, unless the person turns that off. Before sleeping, the Mac tells the other Homes it serves as
a device, which persist `devices.asleep_since` and show it as asleep instead of offline. Each Mac
also supports a `"Keep this Mac awake while plugged in"` power setting
(`apps/desktop/src/app/power-keep-awake.ts`), holding `prevent-app-suspension` only on AC power so
idle Macs stay reachable while plugged in.

**First run.** The Opensteer account is the front door on the Mac, the phone and the account's
website: one primary action, Sign in. After sign-in the account decides what comes next: one
Home opens by itself (on the Mac and the phone, never on the website); none asks "Where should
your Opensteer live?" (this Mac, free while it is awake, or an Opensteer Cloud Computer at the
price checkout sells now, from the account's `offer`); several are a list. From there onboarding
goes directly to **Your AI** (confirming any detected AI explicitly as `"Using <AI> · Change"`,
never skipping silently) and straight into Home; OS permissions and adding devices happen on demand
or from Settings → **Set up Opensteer** (`packages/core/src/setup-view.ts`). Starting a Home on the
Mac while signed in creates it, links it to the account and turns Remote access on in one step
(`remoteAccessOnWhenSignedInStart`, `packages/client/src/host/remote-access.ts`). "Use without an
account" starts the same Home as always and it never has to sign in; such a Home shows one card
inviting sign-in. Tailscale, an own address and pairing codes are under Remote access → Advanced
("Private network"). The phone shows no Cloud Computer price and no purchase button
(`phoneShowsCloudComputerPrice`, `apps/mobile/src/screens/cloud-computer-entry.ts`). Every client
names a Home's kind from one table (`homeKindWords`, `packages/control-plane-protocol`).

The Host never opens a device's files. The Home's own computer creates the Agent home folder and
serves bounded listings, previews and bytes over its authenticated channel. Devices always dial
the Home; nothing dials a device.

**Remote access self-heal.** When Remote access is on through Opensteer Connect, the Mac app keeps
that already-committed route reachable across sleep/wake, offline boots, network switches and
deleted Cloudflare tunnels without asking the person to toggle it off and on. Just like liveness
refresh for an already-committed Connect route (`alreadyCommittedConnectRoute`), re-provisioning
its tunnel credential (`connect-repair` in `requireRemoteAccessOperation`) is admitted without a
fresh door operation **only** when `mode === "connect"` and the Account returns either the exact
committed origin or its signed rehome target for this deployment (widening nothing, and recorded as
`remote-access.connect-repaired` in activity). The person's explicit retry sends
`personal.remoteAccess.request` with `{ action: "repair" }`. The Home tracks live connector health
in memory (`reach`: `live`, `connecting`, or `down`) from the desktop app's projection reports so
clients never claim Remote access is live while the tunnel is down. During a Connect domain
migration (`OPENSTEER_CONNECT_LEGACY_DOMAINS`), the Account keeps the retired hostname on the same
tunnel for 30 days and the Home accepts both origins so existing connected agents do not break.

A Mac that serves another Home as a device runs that Home's tasks: every device Runner the app
starts is enrolled with `agents`, and there is no per-Mac choice about it
(`apps/desktop/src/supervisor/local-runner-service.ts`; device membership file version 6 in
`device-membership.ts`). The device's Run tasks switch, on the Home, is what turns it off.

### The Linux Home

The same Home on a Linux server, packaged in `deploy/home` ([operator guide](../deploy/home/README.md)).

- **One HTTPS origin** behind Caddy, with automatic TLS. Seven services with separate state: the
  Host, PostgreSQL (no network listener), the gateway, the Runner, the browser, the browser's
  egress proxy and the messaging runtime, run as one Compose pod.
- **Separation.** The Host's keys and database credentials live in a volume the Runner does not
  mount. The Runner has no capabilities and a seccomp policy. Engines run as the Runner's own user
  under their own sandbox and safety modes, exactly as on a Mac.
- **Your own agents** on a Linux Home: the image ships Codex, Claude Code, OpenCode and Pi, and
  Antigravity downloads itself. Grok, Muse Code and Cursor are not in the image; they show as not
  installed.
- **A Linux server as a computer.** A server can also join a Home without hosting one: Add a
  device → Linux server gives a one-use command, with Docker or without, that starts a Runner with
  an enrollment token (`computerConnectionCommands`,
  `packages/client/src/computers/connection-commands.ts`). It runs tasks like any computer the
  person connects. Marked Temporary, it is enrolled with `ephemeral: true`, its container runs with
  `--rm` and no volume, and the Home removes it 10 minutes after its Runner disconnects.
- **Claim.** A self-hosted Home prints a single-use setup link for the first owner (24 hours by
  default). A managed Home is claimed through the person's Opensteer account. There is no local
  bootstrap.
- **Backup and restore.** Encrypted restic backups to S3-compatible storage. A restore goes into
  new volumes; the old set stays until the new one is healthy, and a claimed Home is not restored
  over without `--replace`. The check is made once: an operator must prevent claims during a manual
  cutover, because a claim that lands between the check and the swap is lost. Recovery journals are renamed out of the way before removal;
  conflicting evidence stops for an operator.
- **Update and rollback.** An update saves a database dump first. Migrations only add, so a
  rollback restarts the previous images and keeps the data. A managed Home accepts only
  digest-pinned images and refuses an update feed whose address does not resolve to public IPs.

### The Opensteer Cloud Computer

An Opensteer Cloud Computer is two things Opensteer runs for one person, bought through web
checkout with Stripe:

- **Their own small VM, which is their Home.** One Google Compute Engine VM per person, `e2-medium`
  (4 GiB) by default, running the Host, its PostgreSQL, the Runner of the Home's own computer
  (where tasks run unless the person picks another computer), the gateway and the Channel Runtime.
  No browser runs in it. It sizes each service's CPU and memory limits from the machine it is on;
  the limits are ceilings, nothing counts Runs, and when Runs outgrow the machine the kernel ends
  the plugin engine or a Run before the Host or PostgreSQL (`home_limits` in
  `deploy/home/common.sh`).
- **Their browser, in the browser pool.** The pool is a set of shared Compute Engine hosts. Each
  person's browser is its own Firecracker micro-VM on one of them, and their browser profiles live
  on that host's durable profile disk, in the part kept for their slot. What they share with other
  people is the host machine, that disk and the pool's software, never the micro-VM. Their pages
  leave through an egress proxy assigned to them alone, whose password only the pool host is
  given.

Every Cloud Computer's browser runs in the pool: the account service and the reconciler refuse to
start without the pool's settings. A Linux Home on a person's own server and a Mac Home keep their
browser on the same computer, as before. The account service holds a desired state; a reconciler
outside the Home (`apps/home-provisioner`) makes it true for both the VM and the pool, journals
each provider write, and reports back. See [cloud-computer-operations.md](cloud-computer-operations.md).

- Sign-in is through the person's Opensteer account. A replacement made from a snapshot keeps the
  owner; the old VM is deleted only after the account has issued the owner a sign-in to the
  replacement.
- Public page loads leave through the person's pinned egress proxy, from their browser's
  micro-VM, and fail closed when it is missing or broken. This is a browser setting, not a
  boundary against an agent that controls the browser. Task shells use the VM's own address. The
  person sees the proxy's address as the Browser IP.
- A Cloud Computer that is turned off is **Suspended**. "Last backup reported by this Cloud
  Computer" is what the computer reported.

**What the verifier proves.** `scripts/verify-home-deployment.mjs` builds the images and runs 34
checks against a real Linux Home in a local VM, or on the Linux server it runs on with
`OPENSTEER_HOME_VERIFIER_TARGET=local`: the seven services, HTTPS, no local bootstrap,
single-use setup and claim, Runner enrollment, Codex running as the Runner user in Agent home with
its account's own home, CDP through the gateway with a one-use ticket, egress through the
pinned proxy failing closed, no PostgreSQL listener, firewall rules, a Host restart keeping the
claim, backup, restore, refusal without `--replace`, image-only rollback and the managed install.
On Colima it runs arm64; locally it runs the server's own architecture. It does not prove
public certificates, real IPv6, a pristine Ubuntu install or a VM reboot.

## Problems and reports

A **problem** is a code from one table (`packages/protocol/src/problems.ts`): a severity
(someone has to act now, or worth knowing), one plain sentence with what to do, and at most a few
fields that are enums or bounded whole numbers. Its schema is strict, and
`packages/protocol/src/problems.test.ts` fails if a free-text field is ever added, so a problem
never carries an address, a title, task text, a file path, an account or device name, a token or
an error's own words. A Home derives its problems from what it already keeps
(`readStoredProblems`, `packages/database/src/home-problems.ts`) and from what its machine's
maintenance writes as fixed values (`deploy/home/machine-status.sh`); one read gives them
(`HomeProblems`, `apps/host/src/problems/home-problems.ts`). Adding a code is one entry in the
table and one place that counts it.

Who learns what depends on who runs the machine:

1. **The person, always.** Settings → General → Problems shows this Home's problems in the
   table's words. Nothing leaves for that.
2. **Opensteer, for what it runs itself**, with no question asked, because it is its own
   infrastructure. Its services log one stable event for each failure the
   [runbook](cloud-computer-operations.md#when-something-goes-wrong) names
   (`apps/control-plane/src/server/events.ts` and the provisioner's `home-provisioner.*`), with
   the same field names everywhere. Each job that must run sends a heartbeat, an HTTP GET to an
   address from configuration, at the end of each successful pass. The alerts are files in
   [deploy/monitoring](../deploy/monitoring/README.md). The event that matters most is its own:
   `account.cloud_computer.not_ready`, a person who paid and has no working Cloud Computer. Each
   Cloud Computer's Host sends a **health report** every 15 minutes, with the credentials its backup
   report uses. The account keeps only the latest one (`cloud_computer_health`, shown to the
   operator in `show <id>`). When a report names a problem that needs someone, the account logs
   `account.cloud_computer.unhealthy` with the computer's id, its version and those codes, and Cloud
   Logging keeps that line for its retention period. The person sees the exact bytes in that Home's
   Settings ("What Opensteer can see about this computer"). **What the operator of a Cloud Computer
   can see:**
   - the report: the computer's kind and release version, its disk as a range, each service healthy
     or not, its last backup and update results with their times to the minute, and its problem
     codes with their fixed details, counts and times to the minute;
   - the address the report comes from, which is the computer's own;
   - the account's own record of its setup, billing and backups.

   **What it cannot see through these:** anything the person or an agent did or holds on it,
   including pages, tasks, messages, files, accounts, sign-ins, names, logs and error text.

3. **People's own devices send nothing.** A Mac Home, or any Home whose operator set no collector,
   has no switch, no timer and nothing to send; its Problems page says that nothing about these
   problems leaves this computer. **A self-hosted Linux Home** (`deploy/home`) sends the same health
   report every 15 minutes to its operator's own collector only when that operator sets
   `OPENSTEER_HOME_PROBLEM_REPORTS_URL`: the operator's setting is the consent, the person's Settings
   shows the exact bytes, and what the collector keeps is up to whoever runs it. No person's app and
   no agent can turn it on, off or point it anywhere.

The machine status is read only where `OPENSTEER_MACHINE_STATUS=root-maintenance` says root's
maintenance writes it (`deploy/home` sets it). There the file is in `host-data`, which no Runner
mounts, and the Host itself writes only in subfolders of that volume. Anywhere else an agent's shell
could write the file, so it is not read.

Rule 3 of AGENTS.md (nothing leaves the Home before it is in the Disconnect set) is about effects
done for a connection, and a report is not one. It is the Home's own, sent on its own timer, never
for a connection or a Run, and carries nothing a connection produced: only codes with their fixed
details, counts, times to the minute, versions and the machine's own status. An
agent reads problems through `opensteer_state` (area `problems`, for the person's own agents and
`everything` grants; outside a grant it does not exist). No tool sends a report, reads one back, or
changes where it goes or what it holds.

**An opt-in report from a person's own Home to Opensteer is deliberately not built.** It would need
someone at Opensteer who reads what it counts, and a way to trust a report: an anonymous endpoint
lets anyone forge counts or crowd real reports out, and the sending address can tie a report to the
person's other requests to Opensteer. Until both exist, every problem stays on the person's own
Home, where they see it.

Not built yet, and where each would attach. Such an opt-in report, and crash reports from devices
(Sentry's protocol, so a self-hoster could point them at their own collector, with the desktop's
`crashReporter` started with uploads off), would each need their own switch for the person, asked
once after setup and off until they choose. A "Report a problem" form would send the Home's report
and the person's own words, after showing both, from the Problems group. Session recording and
product analytics on devices are never to be built.

## What was measured

- **Two unmodified agents on one Home** (`tests/second-agent.integration.test.ts`). A real Home,
  Runner and Chromium. Both agents use the official MCP TypeScript SDK client and the Home's real
  OAuth flow. Agent A has profile A in Supervised and uses `browser_use`. Agent B has profile B in
  Full access and uses stock Playwright over `browser_connect`. Nine claims: each works signed in
  only in its own profile; each has its own task and tab; neither can list, read, open, attach to
  or learn of the other's (refusals match a non-existent item, and `Target.getTargets` shows only
  its own pages); Supervised holds the effect, Allow once finishes it and Don't allow returns
  `declined_by_person`; the Request wording names the agent; the person watches both agents' exact
  pages without interrupting either; Stop ends A's work in flight while B carries on; Disconnect
  closes A's socket, its old token gets 401, it reaches Disconnected, and B finishes; neither
  receives the other's data or any secret.
- **Your own agents do no more database work than on `main`.** Fifteen hot paths of the person's
  own agents were measured against `main`: task read, tab open and close, input to dispatch,
  Runner events, shell read, tab projection, task and Request lists, Runner attach, page commands,
  a plugin call, keystrokes and frames. None issues more statements; several issue fewer (a Run's
  tab open 312 against 344, a Run's plugin call 197 against 210). Wall times show no consistent
  slowdown. `apps/host/src/runtime/personal-hot-paths.integration.test.ts` pins the shell read at 18
  database round trips and the warm tab projection at 1.

## Known limits

- **A filled value is readable in the page.** An agent that controls a page can read a field
  Opensteer just filled. Approval decides which login or card is released, to which site, each
  time. It does not hide the value afterwards.
- **Saved logins and cards work only in the browser of the person's own Mac that hosts the Home.**
  Not on a Cloud Computer, not on another device, not over `browser_connect`.
- **Auto asks the person** before a connected agent's direct effect.
- **A repeat is recognised only with the same `operationKey` or `operationId`.** Without either,
  the key is the MCP call id, and a retried call is a new operation.
- **Disconnect can stay Stopping** for as long as a Runner cannot prove an end. A Runner too old to
  report stop state never proves one. Older CDP routes are closed without being tracked as
  attempts.
- **Disconnected can include an uncertain end.** "Check its last action" marks it.
- **Opensteer can stop what happens next, not undo what was done.** That includes everything the
  person's own agents did for a connected agent with `tasks`, and anything an agent copied out.
- **What a confirmed Stop proves.** A confirmed Stop proves that the engine and every process of
  it that this device can attribute to the task have ended (on Linux, the process supervisor also
  acts as a child subreaper; on Windows, it uses a Job Object; on macOS, detached `setsid`
  descendants can stay alive after a Runner crash until the Runner's next boot reaps earlier boots).
  If the device cannot complete a clean process scan, Stop stays unconfirmed and holds the task. A
  program an agent asked the system to start outside its own process tree — such as an app opened
  through the system, a launch agent, a container, or work on a remote machine — is not ended by
  Stop and is not part of the proof.
- **Two agents granted the same profile share its signed-in state.** Each sees only its own pages
  over `browser_connect`, but cookies and sign-ins belong to the profile. Give each agent its own
  profile to keep accounts apart.
- **An older runtime refuses a connected agent's `browser_connect`** until Opensteer on that
  device is updated. `browser_use` is not affected.
- **The egress proxy is a browser setting**, not a boundary against an agent that controls the
  browser.
- **A connection ends after 90 days unused** and then needs a new sign-in. A connection made
  before refresh tokens keeps its one bearer until the end it had.
- **An `everything` connection lists up to 18 tools.** The person’s own agents can administer the Home.
- **Stop while watching** interrupts the picture until the viewer reconnects.
- **A Mac's sleep notice** reaches the device Runners it serves, not the Runner of a Home on the
  same Mac, and ends only connected agents' computer-use scripts.
- **Backups and the old VM.** "Last backup" is what the Cloud Computer reported. A replaced VM is
  deleted once the account issued the owner a sign-in to the new one, not once a session there is
  proved.
- **The Linux Home verifier does not prove** public certificates, real IPv6, a pristine
  Ubuntu install, or a VM reboot during boot or restore. It proves AMD64 only when run on an
  AMD64 server in local mode.
- **A task does not move between computers.** Its environment is fixed when it is created. A task
  whose computer was removed cannot run again: the removal fails its Runs, and the predicate
  refuses a revoked Runner.
- **Engine sign-ins are per computer.** Engine accounts belong to an environment, so an engine
  signed in on the Home's own computer is not signed in on another one.
- **An away Run's files are on its computer.** What it writes stays in that computer's
  workspace folder unless the agent copies it to Agent home over `ssh`. Saved logins and cards
  stay in the browser of the Home's own Mac.

## Not built, on purpose

Fleets of micro-VMs, a broker across server providers, throwaway CI sandboxes, model or Git
proxies, cookie or event blocklists on the browser protocol, per-site allowlists, per-app tools,
"take over and give back" modes, a Home shared by several people, an organization above a person
that caps what they may grant, a builder for custom roles, and card filling on another device.

For computers that run tasks, a temporary computer is the one lifecycle the Home knows; whatever
boots a Runner with a temporary enrollment token is outside the Home. There is no scheduler, no
placement policy, no model gateway, no forwarding of engine credentials between computers, and
no filesystem shared between them.
