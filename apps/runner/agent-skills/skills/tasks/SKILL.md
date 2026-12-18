---
name: tasks
description: Find, read, create, delegate, continue, configure, queue, interrupt or stop Opensteer tasks.
---

# Tasks and delegation

A task is durable work with its own private history. A delegation gives a task work and returns its result. Native workers end with the Run. `opensteer_task_delegate` starts independent work that can continue after a call ends. Voice has no default task. For operations on existing work, name its `taskId`.

- Reminders, schedules, monitors and watches: opensteer:automations.
- New work: `opensteer_task_delegate`, naming any skill it should use, with `model` and `aiAccountId` when it needs a particular model. Finished task: `opensteer_task_delegate` with `taskId`. Active task: `opensteer_task_send`. A top-level task nothing returns from: `opensteer_task_create`.
- Tasks nested under or delegated by yours: `opensteer_task_list` with `parentTaskId`. A nested task can have a null `delegationId`. What one did and where: `opensteer_task_read`, with `view: "activity"` for its tools. One delegation's state: `opensteer_delegation_status`.
- Pause work: `opensteer_task_interrupt`, resumable with `opensteer_task_resume`. Stop a delegation for good: `opensteer_delegation_cancel`.
- AI account or model: `opensteer_task_configure`. Waiting inputs: `opensteer_task_queue`. Rename, done or reopen: `opensteer_task_update`.
- Groups: the person's named sections of their task list ("Sales"), in `opensteer_state` `settings` `taskGroups`. A group is not a folder on disk. Put a new task in one with `groupId` on `opensteer_task_create`, and a task in or out with the `thread.group.set` command; `task.group.create` (with `threadId`, the group takes that task and stands where it stood), `task.group.rename` and `task.group.delete` change the groups themselves. Reuse a group that fits before making one.

Runs and programs get a delegation's final result automatically unless they read it first through `opensteer_delegation_status` or a settled wait. Waits (`opensteer_delegation_wait`, `opensteer_task_wait`, `opensteer_task_delegate` mode `wait`) last at most 100 seconds, and a timeout or disconnect stops nothing. An empty result still settles the delegation. Connections get no delegation: they wait on `taskId`.

Delegation preserves the access ceiling, and `accessMode` on a new task lowers it for work that should hold less than you do; it can never raise it. A delegated task sits inside the delegating task unless you pass `topLevel: true`, which puts it in the person's task list; Voice's tasks are always there. Either way its result returns to you. Use `ask_person` or `send_to_person` to reach the person, or `show_to_person` in a Run with tab tools. On a delegation, report to the delegating task unless told to notify, ask or show the person directly.

Read [coordination](references/coordination.md) to pick a target, message, delegate or forward places; [lifecycle](references/lifecycle.md) for results, blockers and cancelling; [show](references/show.md) to show a tab or task; use `opensteer_task_read` `query`, `cursor` and `itemId` to search and page earlier context; [plugin pages](references/apps.md) to show, open or use a plugin's page (an app; build one with opensteer:plugins); [settings](references/settings.md) for task naming, background models and task folders. To change how Opensteer itself looks, on the web, desktop or phone, use opensteer:interface.
