# Customizing the phone interface

The phone app's frame is native and always stays: navigation, the Home switcher, tasks, threads,
the composer, the live browser, Needs you and Settings. A phone interface adds to it, and is
published from one folder in Agent home with nothing to build:

- `layout.json`, at the folder's root: sections drawn natively in the sidebar, below Tasks. Each
  shows the rows a plugin's read tool returns.
- Optionally the interface's own web screens: static files beside it, with `index.html` at the
  root. A section names the screen its rows open. Screens run as the person, with a native header
  and back swipe.

Plugins bring the data; the interface owns its looks. When one plugin brings both, a row can open
that plugin's own page instead (`{ "page": ... }` below), with no screens at all.

## layout.json

```json
{
  "version": 1,
  "sidebar": [
    {
      "id": "t3-code",
      "title": "T3 Code",
      "rows": { "plugin": "app_…", "tool": "listThreads" },
      "open": { "screen": "/thread" }
    }
  ]
}
```

At most 8 sections and 16 KiB. `id` is lowercase letters, digits and `-`; `title` at most 60
characters. The tool must be a read tool (`readOnly`, or `readOnlyHint` for MCP) of a plugin that
is on; it is called with `{}`. A tapped row opens `open.screen` with `?row=<row id>` added
(`/thread?row=t-1`). Without `open`, a row opens what it names itself.

The tool's value is `{ "rows": [...] }`, at most 50 rows with unique ids:

| Field      | Type                                                                              |
| ---------- | --------------------------------------------------------------------------------- |
| `id`       | string, 1–200                                                                     |
| `title`    | string, 1–200                                                                     |
| `subtitle` | string, up to 300                                                                 |
| `status`   | `working`, `needs-you`, `ready`, `failed` or `done`                               |
| `badge`    | string, 1–12, such as a count                                                     |
| `time`     | ISO date-time, shown as "4m"                                                      |
| `open`     | `{ "page": { "path": "/x" } }`, `{ "task": "thr_…" }` or `{ "url": "https://…" }` |

`page` opens the section's own plugin's page at that path. Unknown fields are dropped, and so is a
row that doesn't fit; a value with no `rows` list makes the section say so quietly, and the others
still show. An Off or removed plugin gets its own line.

A section reads only: it can't call a write tool. A screen can (below).

The phone reads a section when it is first shown, when its plugin calls
`ctx.opensteer.changed()`, when the plugin is turned Off or On, removed or updated, on pull to
refresh, and when the sidebar opens with rows older than
half a minute. Nothing reads on a timer, so call `changed()` from the plugin whenever its rows
change.

## Screens

Plain static files: build them first if you use a bundler, and publish the output folder with
`layout.json` copied into it (a bundler's output folder has none of its own). Every path without a
file of its own is answered by `index.html`, so route on `location.pathname`, read the row from
`new URLSearchParams(location.search).get("row")`, and load assets by root-absolute URLs
(`/app.js`, not `app.js`: at `/thread` a relative one would still resolve, at `/thread/1` it
would not). `window.opensteer` is there:

- `plugins.call(pluginId, tool, input?)`: any plugin of the person's, as the person, read or
  write tools alike, with the `plugins.call` result (`completed` with `value`, `refused`, `failed`, `unknown` or `pending`;
  read before acting again after `unknown`).
- `plugins.onChanged(pluginId, listener)`: read again when the plugin's data changes.
- `ui.theme`, `ui.onTheme`, and `--os-*` CSS tokens.
- `ui.navigate({ screen: "/path" })`, `ui.navigate({ appId, path })` for a plugin's page,
  `ui.navigate({ taskId })`, `ui.openLink(url)` and `ui.close()`.

A link opens in the phone's own browser, whether a screen opens it with `ui.openLink` or a row
names it with `{ "url": … }`.

The phone takes one `ui` action per press, within about 1.5 seconds of it. Call it straight from
the tap's handler: one sent later, such as after an awaited `plugins.call`, does nothing, and says
nothing. A plugin's own page can't open the interface's screens; only a screen can.

A screen has nothing else: no storage, no connection, no Home tools. It runs at its own address,
apart from every plugin page and from the screens of every other build.

## Publish

Write the folder, such as `<Agent home>/ui/phone`, then call `opensteer_command` with
`type: "ui.publish"`, `platform: "mobile"` and `path: "ui/phone"`. Each refusal says what to
change. Check `opensteer_state` with `area: "ui"`: `platforms.mobile.active` is the new build and
`layout` is what the phone draws. Phones apply it at once.

A Home with no separate address for pages refuses screens; publish `layout.json` alone there.
Screens open at the Home's page address (`https://<key>.<app host suffix>`, at the Home's own
port): a Home at `home.example.com` might use the suffix `apps.example.net`. The suffix can't be
the Home's own name, a parent of it, or a name under it. The phone must reach that address as it
reaches the Home: its name must resolve there, and its certificate must be one the phone trusts.
If it doesn't, screens and plugin pages say they couldn't load.

`ui.activate` with an older `buildId` rolls back (its screens come back with it), and
`buildId: null` is the standard interface; on the phone, the person taps the Home's name at the
bottom of the sidebar, then **Settings → General → Interface**, which shows what is active and
offers **Use standard interface**. A phone app that does
not read the layout's version shows the standard interface and says why in Settings.
