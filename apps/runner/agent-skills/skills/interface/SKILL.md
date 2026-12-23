---
name: interface
description: Change how Opensteer itself looks or is arranged on the web, desktop or phone, and publish it.
---

# Custom interfaces (Beta)

Change the app itself to redesign Opensteer. For a new page, behavior or persistent data, use opensteer:plugins.

- [Web and desktop](references/web.md) share one build of `apps/web` for the Home, from its public source.
- [Phone](references/phone.md) keeps a native frame. A plugin read tool draws the sidebar body, and you can add web screens. The header, account footer, Home, tasks, composer, live browser and Settings stay native.

`opensteer_state` with `area: "ui"` shows both selections. Publish with `ui.publish`, `activate: false`, and `fromBuildId` if you started from another build. Describe the change and which devices it affects.

Ask the person to confirm by calling `opensteer_command` with `type: "ui.activate"`, the returned `platform` and `buildId`, and `expectedActiveBuildId` equal to the build’s `replaces` (null for Standard). **Use this interface** in the task switches that exact selection. If the request closes, check the current selection before doing anything else.
