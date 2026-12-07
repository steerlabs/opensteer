# Plugin pages

An app is a plugin with a page. Build and publish one with opensteer:plugins when a chart, diagram or interactive page explains the result better than prose; this page covers showing and using pages. The Apps page lists plugins with a page; `opensteer_plugin_list` with `hasPage: true` lists them for you.

## Cards and tabs

- Publishing a page adds a card to the chat, where the person can open it in place. Don't repeat its contents in your reply.
- A tab opens only when you call `tab_open` with `{kind:"plugin",pluginId}`; each plugin page has one tab, which `tab_open` reuses. Open one when the person asks or will keep using the page; a card is enough for a one-off result.
- Closing the tab (`tab_close`) leaves the plugin and its server running. Stop a server with `opensteer_plugin_stop`.
- To use a page server's HTTP API yourself, read the README in its source and call its `localUrl` from `opensteer_plugin_list` with curl or fetch, from a Run on that server's computer. A request may change the plugin's data.

## Page SDK

Pages get `window.opensteer` automatically (types at `/__opensteer/sdk.d.ts`):

- `opensteer.kv.get/set/delete/list`: private per-plugin storage, synced, always available.
- `opensteer.info()`: `{ available, appId, version, access, stale, theme }`.
- `opensteer.tools.list()` and `opensteer.tools.call(name, input)`: this plugin's own declared tools.
- `opensteer.apps.list({ query? })`: the plugins with a page the plugin can see.
- With a plugin connection (declared at publication), its grant and mode decide the rest: `tasks.list/get` (each with `folder`; `tasks.list({ folder })` filters), `requests.list`, `tabs.list`, `automations.list`, live `opensteer.subscribe(["tasks","tabs",…], fn)`, and changes through the command door: `tasks.create({ message, title?, folder? })`, `tasks.send`, `tasks.update` (`title`/`done`/`icon`), `tasks.interrupt`, `tabs.open/close/organize`. A change may return a receipt when the connection's mode asks the person.
- Frame actions: `opensteer.tasks.draft({ folder?, text?, taskId? })` and `opensteer.ui`: `theme`, `onTheme(cb)`, `navigate({ taskId | tabId | appId | path: "/" })`, `openRequest(id)` and `draftMessage({ taskId?, text?, folder? })` (both need a press), `openLink(url)`.
- Handle `available === false` or a missing connection gracefully: tell the person what the page needs.
- Native CSS tokens (`--os-bg`, `--os-surface`, `--os-surface-2`, `--os-border`, `--os-text`, `--os-text-muted`, `--os-accent`, `--os-danger`, `--os-success`, `--os-warning`, `--os-radius`, `--os-font-sans`, `--os-font-mono`) follow light and dark themes.
- Most viewers give a page its own origin, so `localStorage`, cookies, WebSockets and public APIs work. Some have no storage, so the page must load without it. Pages can't receive webhooks or POST callbacks from other sites.

## Shared pages

The person can share a page outside Opensteer through hosting (opensteer:plugins). A shared copy is served from Opensteer's cloud with no `window.opensteer` storage, tools or connection, and no tunnel back to the Home or its servers.
