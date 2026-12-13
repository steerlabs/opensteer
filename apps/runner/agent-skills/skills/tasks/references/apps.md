# Plugin pages

An app is a plugin with a page. Build and publish one with opensteer:plugins when a chart, diagram or interactive page explains the result better than prose; this page covers showing and using pages. The Apps page lists plugins with a page; `opensteer_plugin_list` with `hasPage: true` lists them for you.

## Cards and tabs

- Publishing a page adds a card to the chat, where the person can open it in place. Don't repeat its contents in your reply.
- A tab opens only when you call `tab_open` with `{kind:"plugin",pluginId}`; each plugin page has one tab, which `tab_open` reuses. Open one when the person asks or will keep using the page; a card is enough for a one-off result.
- Closing the tab (`tab_close`) leaves the plugin and its server running. Stop a server with `opensteer_plugin_stop`.
- To use a page server's HTTP API yourself, read the README in its source and call its `localUrl` from `opensteer_plugin_list` with curl or fetch, from a Run on that server's computer. A request may change the plugin's data.

## Page SDK

Pages get `window.opensteer` automatically (types at `/__opensteer/sdk.d.ts`):

- `opensteer.info()` gives `{ available, appId, name, version, latestVersion, connectionAvailable, theme }`. Handle unavailable APIs and missing connections in the page.
- `opensteer.kv.get/set/delete/list` stores private data for this plugin. `opensteer.tools.call(name, input, { idempotencyKey? })` calls the plugin's own declared tool as the owner and answers `{ status, value }` when `status` is `completed`, else a `reason` (a refusal's `code` too; `unknown` may have taken effect; `pending` still runs). Both work without a connection. Reuse the key when retrying a write to retrieve its recorded result.
- `opensteer.home.tools.list()` and `opensteer.home.tools.call(name, input)` use the plugin's connection. Its grant and mode apply. `opensteer.tools.list()` is the older name for listing Home tools.
- The typed SDK methods use that same connection. Read with `tasks.list/get` (filter by `folder` with `tasks.list({ folder })`), `requests.list`, `tabs.list`, `apps.list({ query? })` or `automations.list`. Change things through `tasks.create({ message, title?, folder? })`, `tasks.send`, `tasks.update`, `tasks.interrupt` or `tabs.open/close/organize`. A change may return a receipt when the connection's mode asks the person.
- `opensteer.subscribe(["plugin", "kv", "tasks", "tabs", "requests", "apps", "automations"], fn)` signals when those views should refresh. `plugin` fires when this plugin's sandbox calls `ctx.opensteer.changed()` or its server sends an MCP list-changed notification; read again with `tools.call`. Pass only the kinds the page displays and call the returned function to unsubscribe.
- Frame actions: `opensteer.tasks.draft({ folder?, text?, taskId? })` and `opensteer.ui`: `theme`, `onTheme(cb)`, `navigate({ taskId | tabId | appId | path: "/" })`, `openRequest(id)` and `draftMessage({ taskId?, text?, folder? })` (both need a press), `openLink(url)`.
- Native CSS tokens (`--os-bg`, `--os-surface`, `--os-surface-2`, `--os-border`, `--os-text`, `--os-text-muted`, `--os-accent`, `--os-danger`, `--os-success`, `--os-warning`, `--os-scrollbar`, `--os-radius`, `--os-font-sans`, `--os-font-mono`) follow light and dark themes. Scrollbars are already thin and themed. The page's own CSS always wins over these defaults: restyle scrollbars with `scrollbar-color` and `scrollbar-width`, not `::-webkit-scrollbar`, which Chromium ignores once those are set.
- Most viewers give a page its own origin, so `localStorage`, cookies, WebSockets and public APIs work. Some have no storage, so the page must load without it. Pages can't receive webhooks or POST callbacks from other sites.

## Shared pages

The person can share a page outside Opensteer through hosting (opensteer:plugins). A shared copy is served from Opensteer's cloud with no `window.opensteer` storage, tools or connection, and no tunnel back to the Home or its servers.
