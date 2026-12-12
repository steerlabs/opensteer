# AI engines

Engine sign-ins belong to the computer running the task. When you use an existing
Codex, Claude or Cursor sign-in, Opensteer uses that computer's installed CLI.
Available models and features depend on the engine and its version.

The [engine catalog](../packages/core/src/harness-catalog.ts) lists supported
features. See `pnpm engines --help` for versions and model checks.

[Voice](voice.md) explains which engines can take calls and how the agent
can use other engines for delegated work.
