---
name: plugins
description: Find and call plugin tools, combine calls in JavaScript, install catalog plugins, or build and publish your own plugin, including an app (a plugin with a page) and a server on one of the person's computers.
---

# Opensteer Plugins

A plugin is the one thing Opensteer installs: sandboxed tools, a page, a server on one of the person's computers, or a combination. An app is a plugin with a page: the Apps page lists plugins with a page, and Settings › Plugins lists them all. "Build me an app" means publishing a plugin with a page.

## Use plugin tools

Use `plugin_search` to find exact paths and input types. Search by the task ("send email"), not only the service's name, and read a plugin's own instructions with `plugin_skills` before first use. Call one or a few independent tools with `plugin_call`; use `plugin_describe` for full signatures. When results feed other calls, or a large result needs filtering, read [Code mode](references/code-mode.md) and use `plugin_execute`.

`opensteer_plugin_list` pages installed plugins (follow `cursor`) with their active `version`, `hasPage`, server state, account links and status; pass `hasPage: true` for apps, `query` to filter by name, or `pluginId` for every kept version of one plugin. Its `local` field lists device data apps with tool counts. A server shows its computer and state; a page server also shows the `localUrl` to call from that computer. Find a catalog entry by service or purpose with `opensteer_plugin_catalog` (page with its cursor); install it with `opensteer_plugin_install`, `source:"catalog"` and its `catalogId`. URLs use `source:"mcp"`, `"openapi"` or `"graphql"`, plus `url` and `name`.

Accounts and input belong to the person in Needs you. Follow the result's `next`. Blocked namespaces and individual tools carry `code`, `message` and `next`; readable tools remain usable when a write needs more access. Follow the blocked tool's next step before calling it; a stopped server starts with `opensteer_plugin_start`. A task ceiling cannot be raised by another grant, and an offline device needs its owner rather than another request. After the person answers, use `plugin_resume` with the executionId; never rerun the source to continue it. Earlier effects survive errors and cancellation. See [Accounts and approvals](references/accounts-and-approvals.md).

## Build and publish

For a [new sandbox plugin](references/plugin-format.md), use `apps` 2 and Effect 4. `opensteer_plugin_try` builds a disposable draft with fake accounts and network off by default. Keep existing plugins in their own format, including [classic plugins](references/plugin-format-classic.md). See [Writing a plugin](references/writing-a-plugin.md) for pages, servers, updates and `opensteer_plugin_publish`. A folder in Agent home is a draft; the published version is the truth. Sandbox code reaches only the public internet, so anything on localhost or the person's network (a local app such as T3 Code, a TV, a light) needs a server part placed on the computer that reaches it. `opensteer_plugin_start` and `opensteer_plugin_stop` run and stop a server; `opensteer_plugin_export` writes a sandbox version's source back into Agent home; `opensteer_plugin_activate` rolls back to an earlier numeric `version`; `opensteer_plugin_remove` removes any plugin. To open or embed a page, see opensteer:tasks.

To make an app, command-line tool or network device on the person's computer usable, prefer: Opensteer's device data apps for protected data; the program's own interface (official CLI, a server it ships, AppleScript or Shortcuts, a local API, its files) wrapped in a server part (opensteer:devices for devices); a reverse-engineered one only when the person asks and accepts its maker may block them; `computer_use` last. Mac app windows and phone screens (Android Agent Phones and Mac-driven iPhones) use `computer_use`.

Sandbox references cover [accounts and providers](references/plugin-accounts.md), [data and files](references/plugin-data.md), [jobs and workflows](references/plugin-background.md), [MCP tools and skills](references/plugin-mcp.md), [API wrappers](references/plugin-wrappers.md) and [testing offline or on the Home](references/plugin-testing.md).

## Device data apps

Device data apps are Calendar, Contacts, Reminders and Messages on a Mac, and Calendar, Contacts, Reminders, Photos and Location on an iPhone; their tools appear in `plugin_search` under their own namespaces. These concern apps on the person's devices, not published plugins. To get one that is not listed yet, or read-write on one, call `access_request` with `ask: { kind: "data-app", dataApp, access }`, adding the `computerId` it is on when known, and a one-sentence `reason`. The person answers in Needs you. Read [Apple Messages](references/apple-messages.md) before querying, exporting or sending in Messages.

## Background work and skills

Use `plugin_resources` to read schedules and runs, live-first workflow history (follow every cursor), and webhook subscriptions. `opensteer_plugin_resource_update` configures or runs schedules, starts or stops workflows, and removes webhooks. New-format plugins start workflows in their own code and cannot receive inbound webhooks. For a classic plugin, use one stable key per intended workflow start so an interrupted start can be recovered without duplicating it. Runs remain readable and stoppable when the current plugin no longer declares them.

Use `plugin_skills` for account-dependent live skills: `{}` lists, `{app}` lists one namespace, `{app,name}` reads a skill and `{app,name,file}` reads a reference. Classic packaged text skills also arrive natively from the active version without starting the engine.

The person alone links accounts and enters credentials and server secrets, finishes manual webhook setup (which can reveal a signing secret), and confirms provider-side webhook cleanup. Agents can request account consent through `access_request` (kind `plugin-account`) and explain which Plugins control needs attention. These decisions attest consent or external setup; an agent must not attest them for the person.
