# AI engines

Opensteer runs coding agents through one driver per engine (`packages/harness-*`). What each engine supports is declared in [harness-catalog.ts](../packages/core/src/harness-catalog.ts). `pnpm engines --help` covers version pins, qualification against real accounts and new models.

## Whose engine runs

- An account that uses the person's own Codex, Claude or Cursor sign-in runs the CLI installed on that computer, so the credentials and the executable come from one install. When that CLI is missing the account says so; a shipped engine does not stand in for it.
- Shared Runners run the engines Opensteer ships.
- Antigravity is downloaded from Google's pinned archive rather than shipped.
- Local model servers are found on loopback without sending a key. A key is copied only when the person clicks Connect.

## Where model lists come from

Each engine reports its own models. Codex's server filters by client version, Claude compiles its list, Pi bundles a snapshot, and OpenCode and an installed Cursor discover theirs. A Claude model outside its reported list would run with the wrong context and output limits. A local model whose context window is unknown shows as unavailable.

## How engines differ

- **Claude:** organization-managed Claude policies override the settings Opensteer applies per Run.
- **OpenCode and Pi:** neither has a per-command sandbox; their modes govern approval prompts only.
- **OpenCode:** child-session permission rules depend on project-level OpenCode config staying disabled. OpenCode 2.4.5 accepts native steering, including images, at execution step boundaries. Its subagents run in the background. Opensteer holds the Run open for their results and interrupts child sessions and background jobs when the Run stops.
- **Real accounts:** long Request holds and Claude Workflow containment are shown only by `pnpm test:engines`, which runs against real accounts.
