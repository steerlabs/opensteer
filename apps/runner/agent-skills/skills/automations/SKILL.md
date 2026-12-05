---
name: automations
description: Create, inspect or repair schedules, reminders, webhooks and continuous watches.
---

# Opensteer automations

An automation is a script that runs on a schedule, at a webhook URL, or continuously (watch). Write a normal file in the folder you work in, run it in your shell to test it like any file, then register its text and source with `opensteer_automation_create` (default interpreter: Node; pass `interpreter` argv such as `["python3"]` or `["bash"]` otherwise). To change it, edit the file, test it, and register the updated text with `opensteer_automation_update`.

When an action's outcome arrives later and the person would want to hear it (e.g., message to a seller, submitted application), offer once via `ask_person` to watch for it (naming what and how often); build only on their yes.

Check `opensteer_automation_list` before creating overlapping work. Placement and monitor pattern:

- **Reminders:** stay in the asking task (omit `taskId` inside a Run).
- **Ongoing monitors:** create with `ownTask: true` (unlisted linked task). Check in code first; store state under `automations/<automation-id>/` in the script's working folder. When a model check is needed, queue the monitor task with `freshContext: true` and include criteria, asking-task ID or email destination, and state path in every wake. Start child checks from the monitor task so results return there. Send real finds to the asking task via `opensteer_task_send` `delivery: "queue"` (a `report` never notifies) or email via a connected plugin. On each background wake, briefly record what happened even when nothing changed.
- **New listed task per run:** have the script call `opensteer_task_create`.

Automations are personal and require full access to create, edit scripts, change timing, run manually, or archive; tell the person when creating or changing one. Opensteer owns background memory jobs: pause/resume only, never archive or edit scripts.

Scripts run on their task's computer in its working folder with its authority, calling Opensteer via `opensteer` CLI on `PATH` (or MCP via `OPENSTEER_MCP_URL`/`OPENSTEER_MCP_TOKEN`), with a Run's tool set (including `computer_use`, `browser_*`, `app_*`, `plugin_*`, `opensteer_task_send` and `opensteer_task_delegate`) minus tools that ask or approve on the person's behalf. They can wait on a `delegationId` (`opensteer_delegation_wait`, up to 100 seconds) or a `taskId` (`opensteer_task_wait`). They cannot approve, grant access, handle sign-in credentials, or raise their ceiling. Manual runs (`run_now`) have real side effects and apply only to non-archived schedules and webhooks. Failures and watch crash loops notify the task without auto-pausing; pause manually if nothing should run. Preserve person pauses and site limits (never change identity/session to bypass a block). Verify actual effects before claiming an automation works.

- [Running scripts](references/scripts.md): CLI, `OPENSTEER_EVENT`, secrets, exit codes, output bounds.
- [Controls](references/controls.md): creating, updating, `reschedule`, `run_now`, `cancel_pending`, repair.
- [Reminders](references/reminders.md): one-shot reminders and time zones.
- [Watches](references/watches.md): continuous scripts and proof rules.
- [Recovery](references/recovery.md): retries, backoff and handoffs.
- [Verification](references/verification.md): execution evidence and freshness.
