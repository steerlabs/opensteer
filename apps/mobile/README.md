# @opensteer/mobile

The Expo client for iPhone and Android. The [mobile skill](../../.agents/skills/mobile/SKILL.md) holds
builds, installs and device tests. Expo Go cannot supply this app's native modules or OAuth scheme,
so use a custom client.

[src/config.ts](src/config.ts) owns bundle configuration and [app.config.ts](app.config.ts) owns
native prebuild inputs. Every `EXPO_PUBLIC_*` value is public: never put a secret there. Never set a
development or preview build profile on a build that reaches anyone but developers, because those
profiles allow simulated authentication and Host behavior in Release bundles. A bundle without
`EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN` cannot register Account push or use Connect. Android push
needs the build's private `google-services.json`, which is never committed.

## How screens are arranged

One stack, with the sidebar around it ([src/navigation.tsx](src/navigation.tsx),
[src/top-level.ts](src/top-level.ts)). Keep to these when adding a screen:

- **The sidebar** holds the tasks, one Tabs row and the Home's row. What it opens is top-level: it
  replaces the screen in front and its bar leads with the Menu.
- **A page** is pushed from inside another screen and its bar leads with the native Back alone.
  One object has one page (a task, a tab, a device), the same from every way in.
- **A sheet** (`sheet()`) is a short look or choice. It draws `SheetBar` with one Close, and a row
  in it closes it before leading anywhere.
- **A flow** (`flow()`) is a task with an end, with one way out: Cancel or Done. A flow with steps
  is one modal with its own stack inside it, as adding a Home is.
- **Tabs** are one grid of cards ([src/tabs/tab-list.tsx](src/tabs/tab-list.tsx)), on the Tabs
  screen and in a tab's own sheet. A card's picture is a still the Home already holds
  (`useTabStill`): never start a stream for a card.
- A task and a tab point at each other the same way everywhere: a task lists the tabs it holds in
  its strip, and a tab names the agents in it in its address and its "In this tab" sheet.
