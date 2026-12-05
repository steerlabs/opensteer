# Keeping wanted work recoverable

- Recover failures within authorization and site constraints; an agent-chosen retry budget should not block a different repair supported by new evidence. Preserve person-requested pauses and stops.
- Confirm durable future execution or hand unresolved recovery to the delegating task before ending a Run or pausing the only automation; never promise a retry without a confirmed continuation. Coordinate shared state under `automations/<automation-id>/` so concurrent Runs/Occurrences do not duplicate effects.
- Respect site blocks, rate limits and `Retry-After`; never change identity/session to bypass them. For CAPTCHA, missing credentials, or approvals, notify once and suspend affected checks until resolved without reloading challenges or repeating pending Requests.
- For active cron schedules, `opensteer_automation_control` `reschedule` defers the next run to a future ISO `nextFireAt`, then normal cadence resumes. Workers started by an automation can manage it within their own authority.
