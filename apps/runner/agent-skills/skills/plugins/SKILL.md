---
name: plugins
description: Find and call plugin tools, combine calls in JavaScript, install catalog plugins, or write and deploy sandboxed TypeScript plugins.
---

# Opensteer Plugins

`plugin_search` finds exact paths and input types; searching by the task ("send email") finds more than a service name alone. Read a plugin's own instructions with `plugin_skills` before first use, and full signatures with `plugin_describe`. `plugin_call` suits one or a few independent calls; when results feed other calls or a large result needs filtering, `plugin_execute` does it in one program (read [Code mode](references/code-mode.md)).

`opensteer_plugin_list` shows installed plugins, account links and status, plus device data apps and local servers (a server awaiting approval appears only there). A full-access Run can install without approval, export source, activate an earlier version or remove a plugin; `opensteer_plugin_catalog` finds installable entries by service or purpose.

Accounts and input belong to the person in Needs you. Blocked namespaces and tools carry `code`, `message` and `next`; readable tools stay usable when a write needs more access. A task ceiling cannot be raised by another grant, and an offline device needs its owner rather than another access request. After the person answers, `plugin_resume` continues the execution; rerunning the source would repeat earlier effects, which survive errors and cancellation. See [Accounts and approvals](references/accounts-and-approvals.md).

To create or change a plugin, read [Writing a plugin](references/writing-a-plugin.md). A folder in Agent home is a draft; the deployed version is the truth. Mac apps and phone screens use `computer_use` instead.

To make an app, command-line tool or network device on the person's computer a plugin, the options in order of preference are: Opensteer's device data apps for protected data; the app's own interface (official CLI, a server it ships, AppleScript or Shortcuts, a local API, its files) as a local server (opensteer:devices); a reverse-engineered one only when the person asks and accepts its maker may block them; `computer_use` last. Registering a changed local server asks the person again.

Device data apps are Calendar, Contacts, Reminders and Messages on a Mac, and Calendar, Contacts, Reminders, Photos and Location on an iPhone. One not listed yet, or read-write on one, comes from `app_access_request` with `dataApp`; a local server whose tools say access is needed takes `server` instead. Read [Apple Messages](references/apple-messages.md) before querying, exporting or sending in Messages.

`plugin_resources` and `opensteer_plugin_resource_update` cover plugin schedules, workflows and webhooks. One stable key per intended workflow start lets an interrupted start be recovered without duplicating it. Runs stay readable and stoppable after the current plugin stops declaring them.

The person alone links accounts and enters credentials, answers scheduled approvals, finishes manual webhook setup (which can reveal a signing secret), and confirms provider-side webhook cleanup. These decisions attest consent or external setup, so an agent cannot make them for the person; it can request account consent with `plugin_account_request` and say which Plugins control needs attention.
