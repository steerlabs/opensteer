---
name: app-authoring
description: Build and deploy PluginEngine apps with tools, storage, UI, accounts and background work. Read before creating or changing an app.
---

# Build a PluginEngine app

An app is TypeScript source with a default `defineApp` export from `apps`. Its
`package.json` declares `apps` at the version `framework.release` returns; builds
always link the host's own `apps`. Handlers are ordinary async functions (Effect
stays inside the framework). An app's installed name is separate from its source.

## Choose how to work

With a shell in Opensteer, keep source in a folder inside Agent home, edit with
file tools, and deploy via `opensteer_plugin_install` (`source: "folder"`, with
`pluginId` to deploy a new version of an installed plugin);
`opensteer_plugin_export` writes an installed version to a new folder. There is
no standalone CLI or npm package to install. Without a shell, build and
deploy through `execute`, passing source as data.

## Reference topics

| Task                                                         | Reference                                              |
| ------------------------------------------------------------ | ------------------------------------------------------ |
| Start a new UI with storage from a checked example           | [starter.md](starter.md)                               |
| Declare queries, mutations, schemas, approvals, skills, icon | [tools.md](tools.md)                                   |
| Create, save, deploy, update or select dependencies          | [deploy.md](deploy.md)                                 |
| Build a React UI and subscribe to data                       | [ui.md](ui.md)                                         |
| Store, query or modify app data                              | [storage.md](storage.md)                               |
| Connect provider accounts and check they work                | [accounts.md](accounts.md)                             |
| Add a service: MCP, OpenAPI, GraphQL or another API          | [integrations.md](integrations.md)                     |
| Handle webhooks                                              | [webhooks.md](webhooks.md)                             |
| Emit events that MCP clients such as ChatGPT subscribe to    | [events.md](events.md)                                 |
| Run workflows or scheduled mutations                         | [workflows.md](workflows.md)                           |
| Upgrade an app to a newer `apps` version                     | [upgrades/0.0.1-beta.90.md](upgrades/0.0.1-beta.90.md) |
| Upgrade an app from before `apps@0.0.1-beta.38`              | [upgrades/0.0.1-beta.38.md](upgrades/0.0.1-beta.38.md) |

Load files with the MCP `skills` tool using the returned `version` and `revision`,
for example `{ app: "pluginEngine", name: "app-authoring", file: "ui.md", version, revision }`.
Tools generated from MCP, OpenAPI, or GraphQL are a starting point; write custom
tools beside them with the same account when one is missing or wrong
([integrations.md](integrations.md#custom-tools-beside-generated-ones)).

## Framework reference and tool discovery

The host serves a generated `framework-reference.json` covering every export,
method, option type, JSDoc summary, and the `live-inbox` starter example for the
exact `apps` version this host links. Query it instead of guessing signatures:

1. Call `framework.search({ query: { text } })` on the PluginEngine app to find
   symbols and obtain `{ version, digest }`.
2. Call `framework.describe({ query: { symbol, version, digest } })` (keeping the
   same `version` and `digest`) for full TypeScript signatures, related types,
   and examples. Example symbols: `apps.defineApp`, `apps.oauth2`,
   `apps/openapi.liveOpenapiRouter`, `Sql`, `apps/react.useAppQuery`.

Both `framework.*` tools take `{ query: { ... } }`, unlike `tools.search({ query: "..." })`
which takes a plain string.

Hosted management calls require `organization` from `context.get({})`; local
management calls take no organization parameter.

## Verification and safety boundaries

- Browser code must import server operations as types only and keep shared
  schemas in a separate file.
- Deploying compiles TypeScript but does not typecheck or prove a UI renders;
  verify rendered UI behavior in an authenticated browser session, or report what
  remains unverified.
- Never place credentials in source, browser code, or tool arguments; use the
  account connection flow in [accounts.md](accounts.md).
- Report PluginEngine bugs or friction with `feedback.submit` (see the
  `pluginEngine` skill's `feedback.md`).
