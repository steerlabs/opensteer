# App and phone access

`computer_apps` (pass `computerId` for installed apps) and `apps()`/`phones()` list targets with `access` (`read`/`read-write`) or `blocked: { code, message, next }`. Listing grants no access; follow `next`.

- Prefer plugin data tools (including iPhone Calendar/Contacts/Reminders) over screens. An iPhone screen has its own approval, separate from its driving Mac and its data tools.
- Which Mac: use the computer attached to or named by the person's message; if ambiguous across multiple Macs, ask (this task's Mac may not be the one in front of them).
- `app_access_request`: pass `app` (name/bundleId) + Mac `computerId` (omit for this Mac), or phone `computerId` alone for a whole phone screen (Mac approval never covers its iPhone), plus `access` and `reason`. Pending grants nothing (don't repeat). Delegated tasks can request access within their ceiling and use `saved_login_request` for already-authorized sites ([app sign-in](sign-in.md)). Automation occurrences get no continuation. Blocked apps and excluded categories (password managers, terminals, automation tools) stay off limits.
- Device switches precede approvals: if an online phone/computer shows Apps off, ask once with `computer_access_request` (`access: "apps"`). An iPhone's switches are independent of its Mac's. Never request access for an offline/disconnected device — report its blocker ([phones](phones.md)) without polling.
