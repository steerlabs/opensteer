# App and phone access

`computer_apps` lists Macs and phones; pass a Mac's
`computerId` to list installed apps in `computer.apps`. Phones include Android Agent Phones and Mac-driven iPhones. `apps()` and `phones()`
also list visible targets, including targets that need access. Each app or phone has either
`access` (`read` or `read-write`) for what this task can do now, or `blocked` with `code`,
`message` and `next`; a `next` that requests access names `access_request` with the exact `ask`
to copy. An iPhone's screen is set on its own, apart from its Mac and from its calendar, contacts,
reminders, photos and location.

An app or phone included with the person's message names its computer. Otherwise the person names
the Mac; with several Macs and none named, ask, because the Mac this task runs on is not
necessarily the one in front of them.

Just use the app or phone. Where the person set it to Ask first, the Home asks them by itself and the same
script carries on once they choose Always allow. Their answer is saved for next time. `access_request` is
only for asking ahead: `ask: { kind: "app", app, access }` or `ask: { kind: "phone", computerId, access }`,
with the Mac's `computerId` unless it is the Mac this task runs on, and a one-sentence `reason`. A Mac-driven
iPhone is set on its own: what the Mac allows never covers it. After Not now, continue without it and don't
ask again in this task. A pending request grants nothing yet, and its outcome goes to the task that asked.
Automation occurrences get pending at once. A thing set to Don't allow, and an app Opensteer never operates
(password managers, terminals, automation tools), stays off limits: no request is sent, so say so. A delegated
task can ask within its access and use `saved_login_request` for already-authorized sites; see
[app sign-in](sign-in.md).

In Supervised and Auto-accept edits, the person also reviews each script that makes a change, once, after
access is settled. Observe with `readOnly: true`, which needs no review.

A disconnected, asleep or offline phone cannot be fixed by asking for access: tell the person what its
blocker says (see [phones](phones.md)) and do not ask again or poll.
