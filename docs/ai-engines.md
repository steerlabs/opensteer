# AI engines, accounts, and sources

## Account ownership and selection

The Runner owns credentials; the Host owns account metadata and defaults. A temporary sign-in or
catalog failure never moves an account's default or silently picks another account. Delegation
inherits the parent's engine, source and exact model unless overridden; an ambiguous account is a
refusal ([delegation placement](../apps/host/src/agents/delegation-placement.ts)). The matched live
catalog supplies the native model ID, never client input, and creation, delegation and dispatch
validate against the executing account without substituting a model or option
([model selection](../apps/host/src/agents/model-selection.ts)). Retired option IDs still reach the
driver. An unavailable remembered selection stays visible with its reason, later preferences never
rewrite an existing Thread, and accounts never invent model defaults.

## Automatic model selection

Work the person did not place by hand uses the shared
[resolver](../packages/core/src/model-candidates.ts). Declared preferences and authorized account
eligibility decide; cached usage exhaustion only affects ordering. The Host computes eligibility
for the viewer, and an unbound preference never reaches an `openai-compatible` endpoint.

The person's choices live in `settings.json` in Agent home
([schema](../packages/core/src/background-models.ts)); their agent edits it with file tools and
nothing else writes it. Agent home belongs to the Home's own computer, so its Runner reports the file
and the Host keeps the last valid version: a broken file changes nothing, shows in Settings and
reaches the agent's next Run. The recommended order always follows each role's list, so a stale or
mistyped choice never strands naming or memory.

Selection happens before admission and freezes the endpoint for accepted work. Account changes
must not silently redirect it. Naming can advance after a contained generation failure; memory never
replays accepted or uncertain work on another account.

Claude context measurements describe the latest main-thread request, separately from billed
Run usage, which includes native child work. Cache expiry starts at the reported request send
time, or at `message_start` minus reported time to first token. Missing timing or cache-write
TTL remains unknown; mixed five-minute and one-hour writes use the earliest expiry.

## What a driver declares

Declarations live in [harness-catalog.ts](../packages/core/src/harness-catalog.ts), contracts in
[types.ts](../packages/harness/src/types.ts). Keep driver imports out of client-bundled core. Launch
Node through `HarnessDriverRuntime.nodeExecutable`, because Desktop's `process.execPath` is
Electron. Thread access modes and SSH machine-access modes are separate contracts, and a mode falls
back only to a stricter one. OpenCode, Pi and Cursor cannot implement the routine-action approval
mode. OpenCode's child-session permissions must stay routable to a person before child execution is
on.

Source fields are nonsecret metadata: reject URL credentials and fragments, which would be stored or
logged in clear. Managed secrets enter through `secret-input`, travel once from Host to Runner and
are stored by the driver.

### Models served by a model server

Discovery contacts only loopback and never sends a stored key. A fake
listener can imitate a server, so importing oMLX's key needs the person's explicit action, and the
key never returns to Host or client; prefer its sub key and never read `secret_key`, which grants
admin login. A rejected stored key never falls back to anonymous access. Pi loads custom models only
with an `apiKey` in `models.json`: use an inert placeholder there and keep real keys in `auth.json`.
An unknown context limit makes a model unavailable, never guessed; theoretical context fields are
not served limits ([model-servers.ts](../packages/harness/src/model-servers.ts)).

## What a driver reports

A settled sign-in-required catalog is a normal result, not a retry loop, and CLI sign-in changes
need explicit refresh, never a timed cache. An unlistable or oversized catalog fails rather than
publishing another source or a partial list. Transient provider retries stay working, not waiting
for a person. Capacity exhaustion uses the shared `harness_usage_limit` classification, and
permanently corrupted native sessions use `harness_session_broken` so the Host rotates to a fresh
native session with portable Thread context on the next Run. Antigravity reports a failed model call
as reply text with a normal `end_turn`; its driver inspects both its native SQLite turn log and
stderr markers to classify the failure and drop the echoed reply.

Report usage before terminal events, even on interruption. Costs are list-price arithmetic, not
subscription charges; never invent prices or show an unknown zero price as free. Root usage includes
native subagents. Codex and Claude report cumulative totals across warm Runs (Codex also across
resume), so count only growth for this Run's turns, without recharging history after compaction
resets.

What a native subagent says, thinks and calls is reported against its node through
[`SubagentNodes`](../packages/harness/src/subagent-nodes.ts), never as the Run's own. An event a
driver cannot tie to a child belongs to the Run, never to a guessed child. OpenCode may run custom,
nested and background subagents only because each child session is given its parent's permission
rules, seeded with deny-all and keeping only the child's own refusals
([`opencodeChildPermissionRules`](../packages/harness-opencode/src/configuration.ts)); that holds
while project-level OpenCode config stays disabled. A Claude Workflow member's transcript is read
only inside the Run's own session directory
([workflow-transcript.ts](../packages/harness-claude/src/workflow-transcript.ts)). Replay tests
prove attribution; only `pnpm test:engines` proves a workflow's processes stay inside the Run's
containment.

## Engine releases and new models

Use [upgrade-engines](../.agents/skills/upgrade-engines/SKILL.md) to bump pins, qualify real
accounts or add a model. Engine catalogs are authoritative: forcing an unlisted Claude model can run
it with wrong context and output limits. Codex's server filters models by client version, Claude
compiles its list and Pi bundles a snapshot; OpenCode and installed Cursor discover models alone.

Own-sign-in Codex, Claude and Cursor accounts run the person's installed CLI, so credentials and
executable come from one installation; never substitute shipped bytes when it is missing. Shared
Runners use shipped engines only. Installed minimums move only when driver compatibility requires it
([registry](../packages/harness/src/registry.ts)). Installed-engine updates resolve ownership from
the real executable (a Homebrew Node formula does not own an npm global) and give guidance rather
than guess; they fence affected Runs and sign-ins first, and their output is never published, since
an updater may echo its environment
([engine-installation.ts](../packages/harness/src/engine-installation.ts)).

A new private Codex account starts Codex once on its empty home, then links the shared session store
([materializeOnce](../packages/harness-codex/src/codex-driver.ts)). Codex blocks `initialize` while it
indexes the store it finds at first start, which can block adding an account. A resume finds an
unindexed session by file search, so linking the store after initialization loses nothing. A Codex release that opens a new state database re-indexes linked
homes; that is what the `preparing` state is for.

One Codex app-server serves every Run of an account
([app-server.ts](../packages/harness-codex/src/app-server.ts)); voice calls and Runs a Runner
sandbox wraps keep one of their own. Nothing of a Run lives on that process. Its conversation
carries the Run's command variables in `shell_environment_policy.set`, which Codex applies after
its exclusions, so it must never hold a credential, and the Opensteer MCP token as a literal
`Authorization` header, because `bearer_token_env_var` is read from the shared process. Codex's
skill discovery is process-wide, so every conversation disables what it finds and the model reads
Opensteer's catalog. Opensteer opts out of `turn/diff/updated`, which repeats the whole turn's diff
on one line. Stopping a session unloads its conversations and waits for `thread/closed`: only then
are its terminals and code-mode session gone, and only then does the next load take new
configuration. If Codex never says so, the process ends with every session on it. A subagent's
frames can arrive before anything names it; the router asks Codex for its parent with `thread/read`
and holds later frames until it answers. Sign-in recycles the process, which caches credentials.

Antigravity is neither shipped nor taken from `PATH`: its driver downloads Google's pinned archive,
verifies it and publishes an immutable SHA-256-addressed release
([pin and reason](../packages/harness-antigravity/src/release.ts)). Codex enforces exact approved
[features](../packages/harness-codex/src/features.ts) on shipped binaries and named required/blocked
invariants on ambient user CLIs so newer upstream default-on flags never break Runs while blocked
extensions still fail closed (including at inspection). Claude guards unrecognized tools at call
time in approval modes and downgrades unexpected tool init notices to warnings on personal tasks
while keeping them fatal on isolated non-personal chats (unmanaged MCP servers stay fatal in both).
Cursor's CLI MCP configuration has no per-server tool timeout, so the harness writes only the server
URL and authorization header and cannot pin a Cursor tool-call timeout.

## Where engines run

Every Runner runs its engines as its own user, under each engine's own sandbox and safety modes;
nothing asks what kind of Runner it is. OpenCode and Pi have no per-command sandbox, so their modes
decide only what is asked about. An installed engine a computer lacks reports how to install it.
Engine accounts belong to an execution environment (`harness_instances.environment_id`), so each
computer that runs tasks has its own engines and sign-ins, and the new task composer offers the
engines and models of the computer picked there.
Never advertise a sign-in whose OAuth callback port a Runner cannot reach, and Runner death must end
inspection subprocesses too.

## Opensteer tools through the Runner

The Host builds each Run's tool plan, instructions and skills
([plan construction](../apps/host/src/agents/agent-tools-plan.ts)), and every engine configures its
MCP servers from it; Runners never rebuild a tool list from their own release, and
`toolsRevision` is part of warm-engine identity. Engines never receive a Host token: the loopback
[credential proxy](../apps/runner/src/credentials/credential-proxy.ts) gives each Run a secret
usable only for its tool endpoints, never put on a command line and revoked on interrupt. Loopback
alone is no tenant isolation. Token refresh belongs to the Runner boot holding the Run; refusal ends
access, temporary unavailability does not.

Codex Request tools use a second server so the model calls them directly: code-mode cells can
otherwise yield while the Request is held and let the model keep acting. `longRequestHold` requires
an explicitly configured MCP deadline above the Host hold limit (both Pi deadlines), plus real-account
qualification through the production transport: one invocation must survive the old deadline and
return an unpredictable marker in that same result. Codex must also prove direct invocation and no
other tool activity during the hold; source inspection alone does not qualify the behavior.

Claude defers Opensteer tool schemas through ToolSearch, which must stay available in every mode.
Its synthetic project root supplies loose skills without the real project settings, though CLAUDE.md
and `.claude/rules` can still load. An organization-managed Claude policy overrides Opensteer's
per-Run settings, so Opensteer's guarantees assume none. Engine permission callbacks become Requests
in every access mode. Plugin-tool approvals follow each plugin tool's approval policy.

## Instructions and skills

Skills have unique full names (`plugin:skill`, or bare for loose folder skills); duplicates fail
the Run, and no layer shadows another. Instructions supplement the engine's system prompt and never
confer Host authority. Plugin skills come from the active deployment's cached source, so planning
a Run does not wake the plugin engine. Cross-tool routing stays in the Run guide so Claude can
choose tools before
loading deferred schemas. ACP engines differ in resume and cancellation, so each driver declares
its own rather than inferring it from the ACP version.

Providers cache the prompt as an exact prefix (tools, then system text, then history), so tool
lists and system or developer text must be byte-identical from Run to Run; anything that changes
per Run (time, computers, reports) travels with the turn. A person's app and time
zone belong to the message they sent (`origin`), never to the person, so devices in different zones
never overwrite each other, and a stored input renders the same header bytes whenever it is
replayed. Codex gets application context as keyed turn values, each under its silent 1,000-token
truncation, and never retracts a dropped key, so the driver keeps every emitted key beside the
conversation and empties retired ones
([additional-context.ts](../packages/harness-codex/src/additional-context.ts)); compaction drops
those values without Codex resending them, so they are reinjected after the turn completes, never
during it. Engines without a resumable system channel send stable guidance once per engine process
and again after a change or completed compaction
([guidance-delivery.ts](../packages/harness/src/guidance-delivery.ts)). Cursor's print mode reports
no compaction, so its guidance rides every turn.

## Thread names and symbols

A generated name or symbol never replaces a person's choice, even an identical one. Naming runs
contained without tools, ambient instructions, plugins or history, and never delays Run teardown
or engine reuse ([thread-naming.ts](../apps/host/src/agents/thread-naming.ts)).
