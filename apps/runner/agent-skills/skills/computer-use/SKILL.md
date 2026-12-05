---
name: computer-use
description: Operate desktop app windows and phone screens (Android Agent Phones and Mac-driven iPhones) through computer_use when the task needs their interfaces.
---

# Opensteer Computer Use

`computer_use` runs JavaScript against approved Mac app windows and phone screens (Android Agent Phones and Mac-driven iPhones). Acquired targets join the tab list (`handle.tabId`). State lasts for this Run attempt; later Runs bind again and observe first.

```js
const win = await tab("tab_…");
await win.observe();
await win.click(12);
await win.observe();
```

- Bind via `tab(tabId)`, `app()`/`apps()`, or `phone()`/`phones()`. Windows keep identity (`windowId` from `app.windows()`), never matched by title; closing a tab keeps the window/session running.
- Observe before acting and after any `outcome-unknown` error.
- Prefer plugins/APIs/browsers when available (e.g. Apple Messages and iPhone Calendar/Contacts/Reminders via `plugin_search`). Use `computer_use` for app UIs, mobile-only apps, and messages from a phone's own number. `computer_use` is Run-only; programs and plugins can delegate a task to use it.
- Operate interfaces through `computer_use`, not by reading an app's private data files or using AppleScript, `screencapture`, SSH or synthetic events. Use the computer or phone included/named by the person; an iPhone's driving Mac is never a route to the iPhone.

Read [API](references/api.md) before writing `computer_use` code, [access](references/access.md) when discovering a device or resolving approval, busy or blocked access, [phones](references/phones.md) before operating, unlocking or diagnosing any phone, and [app sign-in](references/sign-in.md) when filling a saved login in a genuine app.
