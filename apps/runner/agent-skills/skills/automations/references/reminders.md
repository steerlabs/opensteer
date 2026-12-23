# Reminders and updates for the person

An automation reaches the person by queueing a message to their task: that task's reply is what notifies them, and its question waits there. A `report` is passive context and notifies no one.

A one-shot reminder lives on the asking task (omit `taskId` inside a Run; connected agents must name it), with `source: { kind: "schedule", at }` in the person's time zone and that date's offset (ask for the zone if it's unknown), and a plain script such as, with `interpreter: ["bash"]`:

```sh
opensteer tool opensteer_task_send '{"delivery":"queue","message":"Reminder: buy groceries (set for 6:00 PM).","taskId":"<task-id>"}'
```

`run_now` on a reminder delivers it immediately, so it is no test. A reminder is set once `opensteer_automation_read` shows its `nextFireAt`.
