---
name: interface
description: Change how Opensteer itself looks or is arranged on the web, desktop or phone, and publish it.
---

# Opensteer's own interface

A plugin brings data: tools that other code calls as the person (opensteer:plugins). The interface is looks: it calls plugins as the person and draws them. When one plugin alone brings both, its own page may be enough; change the interface to combine plugins or to change Opensteer itself.

- **Web and desktop:** one build of `apps/web`, made from Opensteer's public source, which you edit freely. The desktop app shows the Home's web build. See [web](references/web.md).
- **Phone:** the app is native. Its frame is fixed: the sidebar's header and account footer, the Home screen, tasks and the composer, the live browser, Needs you and Settings. You define the sidebar's body, as a tree of native elements a plugin's read tool returns, and may add the interface's own web screens. See [phone](references/phone.md).

Promise only what a platform can do: nothing outside the sidebar's body and the screens changes on the phone, so say so instead of offering it.

A change to the interface is done on a platform only when it is published there. `opensteer_state` with `area: "ui"` lists `web` and `mobile` with the build active on each. Say which platforms you changed, and never claim one you did not publish and check. You cannot see the phone: its publish refusals and `opensteer_state` are your check, so tell the person what the sidebar now holds, not how it looks.
