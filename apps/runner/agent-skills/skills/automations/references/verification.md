# Evidence of execution

- "Created" means the record exists, "test queued" that a manual occurrence was accepted, "activated" that the webhook is accepting requests or the watch's activation is `running`.
- An occurrence-based automation works only after you inspect a terminal `succeeded` occurrence; zero, `pending`, `running`, `unknown`, `failed` or uninspected occurrences prove nothing.
- A manual occurrence (`event.kind === "manual"`) exercises the general path, not the schedule or webhook branches. Judge freshness by `event.scheduledFor` (schedule) or `event.firedAt` (webhook).
- `event.firingId` (`OPENSTEER_FIRING_ID`) is the idempotency key for a firing; persist handled observations under `automations/<automation-id>/`.
