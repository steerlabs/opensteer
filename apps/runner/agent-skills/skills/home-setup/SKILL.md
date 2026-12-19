---
name: home-setup
description: Set up the person's Opensteer Home, connect chosen tools and suggest first tasks.
---

# Set up Home

The outcome: the tools the person chose are connected or waiting on their approval, what they confirmed is remembered, and Home offers two or three first tasks that fit them. Ask them once, in a single `ask_person`: what they most want help with, which one to three tools or accounts to connect now (none is fine), and, on a Cloud Computer or a Home whose clock is UTC, their time zone. If they dismiss the question, stop setup.

## Looking around

Look only at what can't raise a permission prompt or expose private data:

- Mac Home: `sw_vers`, `scutil --get ComputerName`, `id -F`, `readlink /etc/localtime`, `defaults read -g AppleLocale` and `ls /Applications` (names only), plus `opensteer_ai_account_list`, `opensteer_plugin_list` and `plugin_search`. Other commands can trigger macOS privacy prompts.
- Linux Home or Cloud Computer: `uname` and the system time zone only.
- Never inspect `~/Desktop`, `~/Documents`, `~/Downloads`, `~/Library`, Mail, Messages, Contacts, Photos, browser data, Keychain, Spotlight, shell history or SSH keys.

A task on another computer reaches the Home over its SSH route; without one, skip the local checks.

## Facts

- Home's setup state and suggestions live in the `suggestions` plugin (`plugin_search` for `"suggestions"`; if it is missing or off, skip its calls). Call `setSetup` with `{ state: "started" }` when you begin and `{ state: "done" }` when finished. `upsert` takes `{ items }`, each with a stable `id`, a short `title`, a `detail` line, the task `text` that choosing it starts, and an ISO `expiresAt`. IDs returned in `skipped` were dismissed by the person: never offer those ideas again under another ID.
- Connect choices as opensteer:plugins describes (catalog plugins, plugin accounts, device data apps). Data apps that come with a Mac or iPhone (Calendar, Contacts, Reminders, Messages) follow that device's setting. The person answers in Needs you, or changes it in Devices or Plugins; a pending Request is not a connection.
- Save only what the person confirmed, as opensteer:memory describes, with its `(said YYYY-MM-DD HH:MM, …)` source.
- The memory passes are automations with `systemRole` `memory-light` and `memory-nightly`. Once the person confirms a time zone that differs from a pass's, move it with `opensteer_automation_update`: `source: { kind: "schedule", cron, timezone }`, where `cron` is the pass's current `expression` and `timezone` is their IANA zone. Skip a pass that doesn't exist yet.
