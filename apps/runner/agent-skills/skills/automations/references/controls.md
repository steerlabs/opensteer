# Automation controls

- `opensteer_automation_update` requires `expectedRevisionId` from `opensteer_automation_read`. Pending Occurrences stay pinned to their old Revision; cancel them with `cancel_pending` if unwanted.
- `opensteer_automation_control`: `reschedule` (future `nextFireAt`) moves only the next unclaimed cron run without affecting queued/running work; `run_now` creates a real Occurrence with real side effects on a non-archived schedule or webhook (not a dry run; watches cannot run manually; avoid repeating effects while earlier outcomes are `unknown`); `cancel_pending` stops only undispatched occurrences (started work continues).
- Failures and watch crash loops notify the task without auto-pausing. Inspect `activation.lastError`/`stderrTail` (watch) or latest Occurrence `error`/`stderr`, pause if nothing should run during repair (preserving person pauses), fix, then resume.
- One-shot `at` schedules: activating after `at` never fires (`nextFireAt` stays null) — update to a future `at`. Failed one-shots stay listed until fixed, rescheduled, or archived. Succeeded one-shots auto-archive and cannot resume (omitted from the list, still readable by `automationId`); a new reminder needs a new automation.
- Webhook creation returns its address to the creating task for authorized setup; keep it out of version control and memory.
