---
name: automations
description: Look after something overnight or for weeks, or act at a time or on an event. Create, inspect or repair schedules, reminders, webhooks and continuous watches.
---

# Opensteer automations

An automation is a script that runs on a schedule, at a webhook URL, or continuously (a watch). Write a normal file in the folder you work in, run it in your shell to test it like any file, then register its text and source with `opensteer_automation_create`. To change it, edit the file, test it, and register the updated text with `opensteer_automation_update`. Automations act later with their task's authority; tell the person when you create or change one.

## Where it runs and what it can do

- A script runs on its task's computer, in that task's working folder, with its authority, and calls Opensteer through the `opensteer` CLI or MCP ([running scripts](references/scripts.md)). It cannot approve Requests, grant access, handle sign-in credentials or raise its access ceiling.
- A reminder stays on the asking task, and its script tells the person itself with `send_to_person`. An ongoing monitor uses `ownTask: true` and keeps its state under `automations/<automation-id>/` in its working folder; when a check needs a model, it queues its own task with `freshContext: true`, and that task sends real finds to the asking task with `opensteer_task_send` `delivery: "queue"`, for it to tell the person, or by email through a connected plugin. A `report` never notifies anyone. A script that should start a new listed task per run calls `opensteer_task_create`.
- Opensteer never retries a firing and never pauses an automation for failing: failures and watch crash loops notify its task. Pause it yourself if nothing should run while you repair it, and keep any pause the person made.
- Respect site blocks, rate limits and `Retry-After`; never change identity or session to get around them. For a CAPTCHA, missing credentials or a needed approval, notify once and suspend the affected checks until it is resolved.
- After your reply only work your tools run in the background can go on, and it ends if the computer restarts. A program left running also keeps a Cloud Computer up and paid for day and night, so what must happen every few minutes or hours is an automation, not a loop in a program. A later retry or follow-up exists only once an automation or delegated task carries it; never promise one you haven't confirmed.
- How you notice something decides what a Cloud Computer costs. A webhook wakes it only for a real event; a schedule starts it for every look; a watch keeps it up day and night, so take one only for what must be seen within seconds. Where nothing can send and looks must come often, let a small plugin of your own look: its schedule runs on the Home, and only a find wakes the computer ([standing work](references/standing-work.md)).

## Controls

- `opensteer_automation_update` needs the `expectedRevisionId` from `opensteer_automation_read`. Pending occurrences stay pinned to the revision they were created under; `cancel_pending` drops them if unwanted.
- `run_now` creates a real occurrence with real effects, never a dry run; watches can't be run manually. Don't repeat effects while an earlier outcome is `unknown`. `cancel_pending` stops only undispatched occurrences.
- A one-shot `at` schedule activated after its `at` never fires (`nextFireAt` stays null); update it to a future `at`. A failed one-shot stays listed until fixed, rescheduled or archived; a succeeded one archives itself and cannot resume, so another reminder needs a new automation.
- A webhook's address is returned to the creating task for setup; keep it out of version control and memory.

For something to be kept going for weeks, such as customers, a product or the person's own affairs, read [standing work](references/standing-work.md) first. Read [running scripts](references/scripts.md) before writing a script, [reminders](references/reminders.md) for one-shot reminders, [watches](references/watches.md) for continuous scripts, and [verification](references/verification.md) before saying an automation works.
