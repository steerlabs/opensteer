---
name: plugins
description: Find and call plugin tools, combine calls in JavaScript, install catalog plugins, or build and publish your own plugin, including an app (a plugin with a page) and a server on one or more of the person's computers.
---

# Opensteer Plugins

A plugin is the one thing Opensteer installs: sandboxed tools, a page, a server on one or more of the person's computers, or a combination. An app is a plugin with a page, so "build me an app" means publishing a plugin with a page. The Apps page lists plugins with a page; Settings › Plugins lists them all.

## Using plugins

- Read [code mode](references/code-mode.md) before using `plugin_execute`, and [accounts and approvals](references/accounts-and-approvals.md) when a plugin needs an account, input or approval.
- The person alone links accounts and enters credentials and server secrets, finishes manual webhook setup (which can reveal a signing secret), and confirms provider-side webhook cleanup. An agent may ask for these, never attest them for the person.
- A plugin's workflow runs stay readable and stoppable after its current version stops declaring them.

A plugin's server can run on several computers. `opensteer_plugin_list` shows each copy in `server.installations`, with its `deviceId`, state and, if several, the `slug` to call on that computer; `opensteer_command` `plugins.server.start` and `plugins.server.stop` take the chosen `deviceId`. An offline copy needs the person.

A plugin can need a Mac: Messages, Calendar, Contacts and Reminders do. `opensteer_plugin_catalog` names the computers it can run on in `runsOn`; install it with the `deviceId` of the Mac the person means, and macOS asks them there for what it needs. An iPhone with the Opensteer app lends its own Calendar, Contacts, Reminders, Photos and Location without a plugin; their tools appear in `plugin_search` under the iPhone's name. Read [Apple Messages](references/apple-messages.md) before querying, exporting or sending in Messages.

The person sets each plugin, and each computer or account it works through, to Allow, Ask first or Don't allow. Just call the tool: under Ask first Opensteer asks them, and the call goes on once they choose Always allow. A tool they did not allow says so in `blocked`; tell them, and carry on without it.

## Building plugins

Read [writing a plugin](references/writing-a-plugin.md) before creating or changing one, and [plugin pages](references/page-sdk.md) for a page's cards, tabs and `window.opensteer` SDK. A folder in Agent home is a draft; the published version is the truth.

A program on the person's computer (a local app, command-line tool or server) or a device on their network is made usable by wrapping its own interface (an official CLI, a server it ships, AppleScript or Shortcuts, a local API, its files) in a server part (devices: opensteer:devices). Reverse engineer a private interface only when the person asks and accepts that its maker may block them. Mac app windows and phone screens are operated with `computer_use` (opensteer:computer-use).
