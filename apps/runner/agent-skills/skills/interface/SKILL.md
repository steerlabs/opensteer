---
name: interface
description: Change how Opensteer itself looks or is arranged on the web, desktop or phone, and publish it.
---

# Custom interfaces (Beta)

When the person asks to redesign Opensteer, change the app itself. A plugin page alone leaves the shell unchanged. If they also want persistent work or new behavior, use opensteer:plugins as needed and verify both the behavior and the UI.

- [Web and desktop](references/web.md) share one build of `apps/web` for the Home. Edit its public source freely.
- [Phone](references/phone.md) has a native frame. A plugin read tool draws the sidebar body. You can add web screens. The header, account footer, Home, tasks, composer, live browser, Needs you and Settings stay native.

Read `opensteer_state` with `area: "ui"` for selections and drafts. Before the first customization, explain which devices will change. Ask once with `ask_person` in this task whether to try a beta preview or keep Standard. Honor the choice. Skip the question if they already opted into a preview or started an update.

Stage with `ui.publish` and `activate: false`. Verify the returned ID in that platform’s `builds`. Describe the proposed changes and point to review here or in Settings → General → Interface. The phone check verifies the plugin response only. Only the person can apply a preview, restore a build or start an update.
