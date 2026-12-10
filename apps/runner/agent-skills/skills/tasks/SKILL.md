---
name: tasks
description: Find, read, create, delegate, continue, configure, queue, interrupt or stop Opensteer tasks.
---

# Tasks and delegation

A task is private durable work with its own history; a Run is one turn. A delegation is work one task or program gives another, whose result returns. Use native workers for Run-local work, `opensteer_task_delegate` for independent work or durable continuation.

- Reminders, schedules, monitors and watches: opensteer:automations.
- New work: `opensteer_task_delegate`, naming any skill it should use, with `model` and `aiAccountId` when it needs a particular model. Finished task: `opensteer_task_delegate` with `taskId`. Active task: `opensteer_task_send`. A top-level task nothing returns from: `opensteer_task_create`.
- Tasks nested under or delegated by yours: `opensteer_task_list` with `parentTaskId`. A nested task can have a null `delegationId`. What one did and where: `opensteer_task_read`, with `view: "activity"` for its tools. One delegation's state: `opensteer_delegation_status`.
- Pause work: `opensteer_task_interrupt`, resumable with `opensteer_task_resume`. Stop a delegation for good: `opensteer_delegation_cancel`.
- AI account or model: `opensteer_task_configure`. Waiting inputs: `opensteer_task_queue`. Rename, done or reopen: `opensteer_task_update`.

Runs and programs get a delegation's final result automatically unless they read it first through `opensteer_delegation_status` or a settled wait. Waits (`opensteer_delegation_wait`, `opensteer_task_wait`, `opensteer_task_delegate` mode `wait`) last at most 100 seconds, and a timeout or disconnect stops nothing. An empty result still settles the delegation. Connections get no delegation: they wait on `taskId`.

Delegation preserves the access ceiling, and `accessMode` on a new task lowers it for work that should hold less than you do; it can never raise it. A delegated task sits inside the delegating task unless you pass `topLevel: true`, which puts it in the person's task list; Voice's tasks are always there. Either way its result returns to you. Use `ask_person` or `send_to_person` to reach the person, or `show_to_person` in a Run with tab tools. On a delegation, report to the delegating task unless told to notify, ask or show the person directly.

Read [coordination](references/coordination.md) to pick a target, message, delegate or forward places; [lifecycle](references/lifecycle.md) for results, blockers and cancelling; [show](references/show.md) to show a tab or task; use `opensteer_task_read` `query`, `cursor` and `itemId` to search and page earlier context; [plugin pages](references/apps.md) to show, open or use a plugin's page (an app; build one with opensteer:plugins); [customize](references/customize.md) for your own web interface, naming and folders; [customize mobile](references/customize-mobile.md) to build and publish your own phone interface.
