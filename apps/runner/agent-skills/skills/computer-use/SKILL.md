---
name: computer-use
description: Operate desktop app windows and phone screens (Android Agent Phones and Mac-driven iPhones) through computer_use when the task needs their interfaces.
---

# Opensteer Computer Use

`computer_use` runs JavaScript against approved desktop app windows and phone screens: Android Agent Phones and iPhones driven by one of the person's Macs. Each window or phone you acquire is a tab in the person's tab list, and its handle reports `tabId`.

```js
const win = await tab("tab_…"); // a window or phone tab from tab_list or tab_open
await win.observe();
await win.click(12);
await win.observe();
```

- On a Mac, `observe()` after an action already waits up to 1 second for the window to settle, so a `sleep` before it rarely helps. It can for something slower, such as a page loading.
- A window keeps its identity and is never matched by title. If the person closes its tab, the window and your session keep running; if the window itself closed, pick another.
- Apple Messages conversations, photos and files come from the Messages plugin's tools, and an iPhone's calendar, contacts, reminders, photos and location from the tools it lends (`plugin_search`). `computer_use` is for app interfaces, mobile-only apps and messages from a phone's own number. It is Run-only; programs and plugins can delegate a task to use it.
- Operate interfaces through `computer_use`, not by reading an app's private data files or using AppleScript, `screencapture`, SSH or synthetic events. Use the computer or phone the person's message includes or names; an iPhone's driving Mac is never a way to reach it.

Read [API](references/api.md) before writing `computer_use` code, [access](references/access.md) when discovering a device or resolving approval, busy or blocked access, [phones](references/phones.md) before operating, unlocking or diagnosing any phone, and [app sign-in](references/sign-in.md) when filling a saved login in a genuine app.
