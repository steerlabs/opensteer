# Plugin pages

An app is a plugin with a page. The Apps page lists them; `opensteer_plugin_list` with `hasPage: true` lists them for you.

## Cards and tabs

- Publishing a page adds a card to the chat, where the person can open it in place.
- A tab opens only through `tab_open` with `{kind:"plugin",pluginId}`; each plugin page has one tab, which `tab_open` reuses. Closing it leaves the plugin and its server running.
- A page server's HTTP API is documented in the README in its source; call its `localUrl` from `opensteer_plugin_list` from a Run on that server's computer. A request may change the plugin's data.

## Page SDK

Pages get `window.opensteer` automatically (types at `/__opensteer/sdk.d.ts`):

- `opensteer.info()` gives `{ available, appId, name, version, latestVersion, connectionAvailable, theme }`. A page must handle unavailable APIs and a missing connection.
- `opensteer.kv.get/set/delete/list` stores private data for this plugin. `get` and `set` answer `{ entry }`, `list` `{ entries }`, `delete` `{ deleted }`; an entry is `{ key, value, updatedAt }`, and null when `get` finds none, so read `(await kv.get(key)).entry?.value`. `opensteer.tools.call(name, input, { idempotencyKey? })` calls the plugin's own declared tool as the owner and answers `{ status, value }` when `status` is `completed`, else a `reason` (a refusal's `code` too; `unknown` may have taken effect; `pending` still runs). Both work without a connection. Reusing the key when retrying a write retrieves its recorded result.
- `opensteer.home.tools.list()` and `opensteer.home.tools.call(name, input)` use the plugin's connection, with its grant and mode. `opensteer.tools.list()` is the older name for listing Home tools.
- The typed SDK methods use that same connection. Reads: `tasks.list/get` (`tasks.list({ folder?, groupId? })` filters), `requests.list`, `tabs.list`, `apps.list({ query? })`, `automations.list`. Changes: `tasks.create({ message, title?, folder?, groupId? })`, `tasks.send`, `tasks.update`, `tasks.interrupt`, `tabs.open/close/organize`. A change may return a receipt when the connection's mode asks the person.
- `opensteer.subscribe(["plugin", "kv", "tasks", "tabs", "requests", "apps", "automations"], fn)` signals when those views should refresh and returns an unsubscribe function. `plugin` fires when this plugin's sandbox calls `ctx.opensteer.changed()` or its server sends an MCP list-changed notification; read again with `tools.call`.
- Frame actions: `opensteer.tasks.draft({ folder?, text?, taskId? })`, which with a `taskId` puts the words into that task's message box for the person to send (no connection, no second task; needs a press), and `opensteer.ui`: `theme`, `onTheme(cb)`, `navigate({ taskId | tabId | appId | path: "/" })`, `openRequest(id)` and `draftMessage({ taskId?, text?, folder? })` (both need a press), `openLink(url)`.
- Native CSS tokens (`--os-bg`, `--os-surface`, `--os-surface-2`, `--os-border`, `--os-text`, `--os-text-muted`, `--os-accent`, `--os-danger`, `--os-success`, `--os-warning`, `--os-scrollbar`, `--os-radius`, `--os-font-sans`, `--os-font-mono`) follow light and dark themes. Scrollbars come thin and themed; restyle them with `scrollbar-color`, not `::-webkit-scrollbar`.
- Most viewers give a page its own origin, so `localStorage`, cookies, WebSockets and public APIs work. Some have no storage, so the page must load without it. Pages can't receive webhooks or POST callbacks from other sites.

A shared copy (see [hosting and sharing](writing-a-plugin.md#hosting-and-sharing)) is served from Opensteer's cloud with no `window.opensteer` storage, tools or connection, and no tunnel back to the Home or its servers.
