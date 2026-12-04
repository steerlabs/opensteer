# Keeping wanted work recoverable

Recover ordinary failures within the person's authorization and the site's constraints. Choose retries and backoff from the failure and the usefulness of the work. An agent-chosen retry budget must not prevent a different repair supported by new evidence. Preserve person-requested pauses and stops.

Arrange confirmed future execution or hand unresolved recovery to the delegating task before ending a Run or pausing the only automation. Never promise a retry without a continuation that will perform it. Coordinate recovery ownership and shared state across Runs and Occurrences so concurrent checks or repairs do not duplicate effects.

Respect site blocks, rate limits and `Retry-After`. Never change identity or session to bypass them. Follow opensteer:browser for website sign-in. CAPTCHA, missing credentials and approval may require the person: explain the need once and suspend affected checks until resolved, without reloading a challenge or repeating a pending Request. Ask for decisions or access agents cannot supply; otherwise pursue a useful repair within scope.

Carry these goals and the person's criteria into delegated check tasks. Unresolved recovery returns to the delegating task with evidence and a next step. Reusable logic and observations belong under `automations/<automation-id>/` in the folder the script runs in. Repeated checks queue the monitor task with `freshContext: true`; each wake includes criteria, destination and that state path. Start child checks from the monitor task. Briefly record what happened in a background wake; send real finds to the asking task with `opensteer_task_send` queue or email through a connected integration.

For an active cron schedule, `opensteer_automation_control` action `reschedule` accepts a future ISO `nextFireAt` to defer the next run; normal cadence resumes afterward. Pause when nothing should run, and resume when work can continue. A worker the automation started can manage that automation within its own authority without a round trip through Agent home.
