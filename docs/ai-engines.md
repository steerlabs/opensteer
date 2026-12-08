# AI engines, accounts, and sources

Declarations: [harness-catalog.ts](../packages/core/src/harness-catalog.ts). Contracts: [types.ts](../packages/harness/src/types.ts). Model selection: [model-candidates.ts](../packages/core/src/model-candidates.ts), [model-selection.ts](../apps/host/src/agents/model-selection.ts). Keep driver imports out of client-bundled `@opensteer/core`.

## Non-obvious invariants and external engine quirks

- **Node binary in Desktop:** always spawn Node via `HarnessDriverRuntime.nodeExecutable` — Desktop's `process.execPath` is Electron.
- **Prompt-prefix caching:** providers cache prefixes byte-for-byte (tools → system/developer prompt → history). Keep tool lists and system text byte-identical across Runs; send per-Run values (time, computers, reports) on the turn.
- **Per-message origin & timezone:** a person's app and timezone belong to each message's `origin`, never overwritten globally across devices, so replayed history stays byte-identical.
- **oMLX & local model servers:** loopback discovery never sends stored keys. Importing an oMLX key requires explicit user action; prefer its sub key and **never read `secret_key`** (grants admin login). Pi loads custom models only when `models.json` has an `apiKey`, so put an inert placeholder there and keep real keys in `auth.json`. Never guess an unknown context limit ([model-servers.ts](../packages/harness/src/model-servers.ts)).
- **Antigravity:** reports failed model calls as normal reply text with `end_turn`; the driver must inspect both its native SQLite turn log and stderr markers to classify failures and drop echoed replies. Downloaded from Google's pinned archive (neither shipped nor read from `PATH`, [release.ts](../packages/harness-antigravity/src/release.ts)).
- **Claude:** defers Opensteer tool schemas via `ToolSearch` (must stay enabled in every mode; keep cross-tool routing in the Run guide). Organization-managed Claude policies override Opensteer's per-Run settings (guarantees assume none). Cumulative warm usage must count delta per Run without recharging after compaction.
- **Codex:**
  - Server filters models by client version; first start on a linked session store blocks `initialize` to index it, so `materializeOnce` initializes on an empty home before linking the shared store.
  - Shared app-server process ([app-server.ts](../packages/harness-codex/src/app-server.ts)): `shell_environment_policy.set` applies after exclusions (never put credentials there); `bearer_token_env_var` is process-wide (pass Opensteer MCP token as a literal `Authorization` header); skill discovery is process-wide (disable discovered skills per conversation); wait for `thread/closed` before recycling config.
  - Request tools use a second MCP server so code-mode cells cannot yield while a Request is held.
  - Keyed turn values (`additional-context.ts`) silently truncate at 1,000 tokens, are never retracted by omission (must emit empty strings for retired keys), and are dropped on compaction (reinject after turn completes, never mid-turn).
- **Cursor:** CLI MCP config has no per-server tool timeout; print mode reports no compaction so guidance rides every turn.
- **OpenCode & Pi:** no per-command sandbox (modes only govern approval prompts). OpenCode child-session permission rules hold only while project-level OpenCode config stays disabled.
  OpenCode 2.4.5 accepts native steering, including images, at execution step boundaries. Its subagents run in the background. Opensteer holds the Run open for their results and interrupts child sessions and background jobs when the Run stops.
- **Qualification:** `longRequestHold` requires both an explicit MCP timeout above the Host hold limit and a real-account test (`pnpm test:engines`) proving a call survives the old deadline (source inspection alone does not qualify it); only `pnpm test:engines` proves Claude Workflow processes stay inside Run containment.

## Engine releases and new models

`pnpm engines --help` covers bumping pins, qualifying real accounts and adding models.

- **Catalog authority:** never force an unlisted Claude model (runs with wrong context/output limits). Codex filters by client version; Claude compiles its list; Pi bundles a snapshot; OpenCode and installed Cursor self-discover.
- **Own-sign-in vs shipped:** own-sign-in Codex, Claude, and Cursor accounts run the person's installed CLI so credentials and executable come from one install — never substitute shipped bytes when missing. Shared Runners use shipped engines only.
- **Installed updates:** resolve package manager ownership from the real executable (a Homebrew Node formula does not own an npm global), fence affected Runs/sign-ins first, and never publish updater stdout/stderr (may echo env secrets).
