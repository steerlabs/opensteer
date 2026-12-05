# Reminders and updates for the person

An automation notifies the person by queueing a message to their task; that task's reply triggers the normal notification or Needs you. A `report` is passive context and never notifies.

For a one-shot reminder, keep it on the asking task (omit `taskId` inside a Run; connected agents must name it), set `source: { kind: "schedule", at }` using the person's time zone and that date's offset (ask for the zone if unknown), and write a plain script (e.g. `interpreter: ["bash"]`):

```sh
opensteer tool opensteer_task_send '{"delivery":"queue","message":"Reminder: buy groceries (set for 6:00 PM).","taskId":"<task-id>"}'
```

- Do not `run_now` a reminder to test it (that delivers it immediately). Confirm `nextFireAt` with `opensteer_automation_read` before promising it.
- Succeeded one-shots auto-archive and cannot resume; create a new automation for another reminder.
- For ongoing monitors, see `SKILL.md` (`ownTask: true`, `freshContext: true`, state under `automations/<automation-id>/`).
