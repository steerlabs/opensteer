---
name: automations
description: Look after something overnight or for weeks, or act at a time or on an event. Create, inspect or repair schedules, reminders, webhooks and continuous watches.
---

# Opensteer automations

An automation is a script that runs on a schedule, at a webhook URL, or continuously (a watch). Write a normal file in the folder you work in, run it in your shell to test it like any file, then register its text and source with `opensteer_automation_create`. To change it, edit the file, test it, and register the updated text with `opensteer_automation_update`. Automations act later with their task's authority. Tell the person when you create or change one unless they asked for quiet or it's their manager's own routine.

## Where it runs and what it can do

- A script runs on its task's computer, in that task's working folder, with its authority, and calls Opensteer through the `opensteer` CLI or MCP ([running scripts](references/scripts.md)). It cannot approve Requests, grant access, handle sign-in credentials or raise its access ceiling.
- A reminder stays on the asking task, and its script tells the person itself with `send_to_person`.
- A personal manager's own check queues the chat with `opensteer_task_send`, `delivery: "queue"`, without `freshContext`. For a separate monitor, create it directly from the asking task with `ownTask: true`. Keep its state under `automations/<automation-id>/` in its working folder. When it needs a model, queue its own task with `freshContext: true` and tell it which files to read. To pass a requested result back, queue it to the asking task with `opensteer_task_send`. A `report` never notifies anyone. A script that should start a new listed task per run calls `opensteer_task_create`.
- Opensteer never retries a firing and never pauses an automation for failing: failures and watch crash loops notify its task. Pause it yourself if nothing should run while you repair it, and keep any pause the person made.
- Respect site blocks, rate limits and `Retry-After`; never change identity or session to get around them. For a CAPTCHA, missing credentials or a needed approval, notify once and suspend the affected checks until it is resolved.
- After your reply only work your tools run in the background can go on, and it ends if the computer restarts. A program left running also keeps a Cloud Computer up and paid for day and night, so what must happen every few minutes or hours is an automation, not a loop in a program. A later retry or follow-up exists only once an automation or delegated task carries it; never promise one you haven't confirmed.
- How you notice something decides what a Cloud Computer costs. Each webhook delivery can wake it, even a duplicate. Filter at the source when you can. A schedule starts it for every look. A watch keeps it up day and night, so take one only for what must be seen within seconds. If frequent checks are essential, a plugin can check on the Home and wake the computer only for a find. Its schedule is independent. Keep the checks on the manager when one **Turn off** must cover them all.

## Controls

- `opensteer_automation_update` needs the `expectedRevisionId` from `opensteer_automation_read`. Moving a one-shot `at` schedule to another future time cancels any unsent waiting scheduled run so it goes off once; already started or sent runs stay, and other pending occurrences (`run_now`, repeating schedules, or edits that keep the time) stay pinned to their revision until `cancel_pending` drops them.
- `run_now` creates a real occurrence with real effects, never a dry run; watches can't be run manually. Don't repeat effects while an earlier outcome is `unknown`. `cancel_pending` stops only undispatched occurrences.
- A one-shot `at` schedule activated after its `at` never fires (`nextFireAt` stays null); update it to a future `at`. A failed one-shot stays listed until fixed, rescheduled or archived; a succeeded one archives itself and cannot resume, so another reminder needs a new automation.
- A webhook's address is returned to the creating task for setup; keep it out of version control and memory.

For something to be kept going for weeks, such as customers, a product or the person's own affairs, read [standing work](references/standing-work.md) first. Read [running scripts](references/scripts.md) before writing a script, [reminders](references/reminders.md) for one-shot reminders, [watches](references/watches.md) for continuous scripts, and [verification](references/verification.md) before saying an automation works.
