---
name: interface
description: Change how Opensteer itself looks or is arranged on the web, desktop or phone, and publish it.
---

# Custom interfaces (Beta)

Redesigning Opensteer means changing the app itself; a plugin page alone leaves the shell unchanged. New behavior or persistent data behind the design is a plugin (opensteer:plugins).

- [Web and desktop](references/web.md) share one build of `apps/web` for the Home, from its public source.
- [Phone](references/phone.md) keeps a native frame: a plugin read tool draws the sidebar body, and you can add web screens. The header, account footer, Home, tasks, composer, live browser, Needs you and Settings stay native.

`opensteer_state` with `area: "ui"` shows the current selections and drafts. Custom interfaces are a beta: before the first customization, the person learns which devices will change and chooses, through one `ask_person` in this task, between trying a beta preview and keeping Standard. Skip the question if they already opted into a preview or started an update.

Every build is staged with `ui.publish` and `activate: false`, then appears in that platform's `builds`. The person reviews it here or in Settings → General → Interface. Only the person can apply a preview, restore a build or start an update. To ask them to switch now, run `opensteer_command` with `ui.activate` (`platform`, `buildId`, and `expectedActiveBuildId`, null for Standard); they confirm that exact switch in Opensteer.
