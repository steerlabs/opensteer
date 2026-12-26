# Reminders and updates for the person

A script reaches the person with `send_to_person`: its words appear in the script's task and notify them at once, with no model and whatever the task is doing. When an agent should look or decide first, queue the task a message instead (`opensteer_task_send`): that turn's reply notifies them, except in a chat, where only `send_to_person` does. A `report` is passive context and notifies no one.

A one-shot reminder lives on the asking task (omit `taskId` inside a Run; connected agents must name it), with `source: { kind: "schedule", at }` in the person's time zone and that date's offset (ask for the zone if it's unknown), and a plain script that holds the words they will read. With `interpreter: ["bash"]`:

```sh
opensteer tool send_to_person <<'JSON'
{"message":"Reminder: buy groceries (set for 6:00 PM)."}
JSON
```

`run_now` on a reminder delivers it immediately, so it is no test. A reminder is set once `opensteer_automation_read` shows its `nextFireAt`.
