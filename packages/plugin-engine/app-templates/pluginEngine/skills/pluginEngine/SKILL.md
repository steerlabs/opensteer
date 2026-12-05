---
name: pluginEngine
description: Start here. What PluginEngine is, how to find and call app tools with search, call and execute, when to build an app, and when to send feedback.
---

# PluginEngine

## What PluginEngine is

PluginEngine runs apps: TypeScript packages exposing tools, storage, UI, accounts
and background work. Agents reach every app through the MCP tools `skills`,
`search`, `describe`, `call` and `execute`, with each app's slug as its
namespace. Credentials go only through PluginEngine's secure connection links,
never through chat or source code. Some calls pause for user approval.

Read other PluginEngine skills with
`skills({ app: "pluginEngine", name: "code-mode" })`; `skills({})` lists all
available skills.

## Find and call tools

`search({ query: "..." })` returns each tool's exact `path` (such as
`tools.<slug>.<tool>`) and input type; `describe({ paths })` returns full
signatures. Read signatures before calling rather than guessing argument names.

Use `call({ calls: { path, input } })` for a few independent calls; an array runs
concurrently, and each result has `ok` with `value` or `error`.

Use `execute` with a JavaScript program when calls depend on each other or large
results should be filtered before returning. Inside `execute`, tool paths are
async functions, and `tools.search` and `tools.search.describe` work as above.
Read the `code-mode` skill for runtime limits, error shapes, and returning images,
audio and files as content blocks instead of base64 text. When `call` or `execute`
pauses for approval or input, show the request to the user and resume it; never
repeat the call or rerun the program.

## Build an app

Build an app when no existing app provides the tools, data, UI or automation
needed. For a known service, search the catalog first:
`organization.catalog({ query: { search: "gmail", limit: "20" } })`, then
`apps.install` a match or `apps.importCustom` a remote MCP URL. With a shell in
Opensteer, deploy source from a folder with `opensteer_plugin_install`
(`source: "folder"`), else use `execute`; read the `app-authoring` skill first.

## Send feedback

Use the PluginEngine app's `feedback.submit` tool when PluginEngine gets in the
way, lacks needed functionality, works notably well, or the user has feedback.
Never include credentials or user data (`feedback.md`).
