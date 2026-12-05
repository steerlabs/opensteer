# Evidence of execution

- "Created" = record exists; "Test queued" = manual Occurrence accepted; "Activated" = ingress on or watch activation `running`.
- An occurrence-based automation works only after you inspect a terminal `succeeded` Occurrence (never claim success on zero, `pending`, `running`, `unknown`, `failed`, or uninspected Occurrences). Report exact status, exit code, error, stdout/stderr.
- Manual Occurrences (`event.kind === "manual"`) test the runtime/general path, not schedule/webhook branches. Use `event.scheduledFor` (schedule) or `event.firedAt` (webhook) for freshness per the person's requirements.
- Use `event.firingId` (`OPENSTEER_FIRING_ID`) as an idempotency key and persist handled observations under `automations/<automation-id>/`.
- Before delegating with a specific account/model in a script, query `opensteer_ai_account_list` (paging `aiAccountId`/`cursor`) for exact provider/model/options.
