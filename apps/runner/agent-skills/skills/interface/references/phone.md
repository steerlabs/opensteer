# Phone interface

A phone interface is one folder in Agent home, published with nothing to build: `layout.json`,
and optionally the interface's own web screens beside it.

```json
{ "version": 2, "sidebar": { "plugin": "app_…", "tool": "sidebar" } }
```

`sidebar` names a read tool (`query`, or `readOnlyHint` for MCP) of a plugin that is on. The phone
calls it as the person with `{}`, waiting up to 15 seconds; its value, `{ "tree": node | node[] }`,
is the sidebar's body between the fixed header and account footer.

## The tree

A node is text or an element, a flat object `{ "type": "Row", ...props, "children"?: … }`.
Children are a node or a list; lists nest, `null`, `true`, `false` and `""` are skipped, numbers
become text, and text outside `Text` draws as a default `Text`. A prop that is `null` or blank
counts as absent; a required one absent leaves its element out.

- `View`: `style`, `children`. `Pressable`: the same, `onPress`, `menu`, `accessibilityLabel`.
- `Text`: `style`, `role`, `numberOfLines`, `children` (text only). `Icon`: `name`, `size`, `color`.
- `Section`: `title`, `action`, `children`: the sidebar's section head. `action` needs all of
  `icon`, `label` (read to screen readers, not drawn) and `onPress`.
- `Row`: `title`, `subtitle`, `status`, `badge` (1–12 characters), `time` (ISO, shown as "4m"),
  `icon`, `onPress`, `menu`. Its leading mark is the `status` dot, else `icon`, else blank. It shows
  only what the tool last returned: use it for the plugin's own things or your own subtitle/badge.
- `Task`: `thread`, `title`, `menu`: for a live Opensteer task, the phone's row (live state
  and line, unread, time, Done/Reopen, then your `menu`), with your `title`. One the phone doesn't
  hold draws as a plain row (`title`, or "Open task") opening it.
- `Tabs`, `NeedsYou`, `Tasks` (`exclude`: thread ids), `Done`: the phone's own blocks, the
  standard sidebar in that order; any order works, and a tree shows only those it names. `Tabs`
  always draws, as the phone's places (Tabs, Connected agents); `Tasks` its Recent head and open
  tasks, an asking one first (or an empty line); `Done` Done (once any), Scheduled; `NeedsYou`
  draws nothing on the phone, where an asking task leads `Tasks` instead.

A thread id is `thr_` and a UUID, as `opensteer_task_*` tools return it; a placeholder is left out.

- `style` keys: layout `flexDirection` `alignItems` `alignSelf` `justifyContent` `flex`
  `flexGrow` `flexShrink` `flexWrap` `overflow`; spacing `gap` `rowGap` `columnGap` `padding`
  `margin` (each also `…Horizontal`, `…Vertical`, `…Top`, `…Right`, `…Bottom`, `…Left`); size
  `width` `height` `minWidth` `minHeight` `maxWidth` `maxHeight`; look `backgroundColor`
  `borderRadius` `borderWidth` `borderColor` `opacity`; on `Text` only, `color` `fontSize`
  `fontWeight` (a string, `"600"`) `fontStyle` `textAlign` `lineHeight` `letterSpacing`. Numbers
  are points; padding, margin and sizes also take `"50%"`. Publish names any value out of range.
- Colors `text` `textSoft` `muted` `ember` `emberWash` `green` `greenWash` `amber` `amberWash`
  `red` `redWash` `blue` `blueWash` `background` `surface` `surfaceElevated` `surfaceRaised`
  `line` `lineStrong` are the phone's own palette; literals `#rgb`, `#rrggbb`, `#rrggbbaa`,
  `rgb()`, `rgba()` are drawn as given.
- `role`: `displaySmall`, `title`, `body`, `bodyMedium`, `secondary` (default, as rows),
  `secondaryMedium`, `caption`. `status`: `working`, `needs-you`, `ready`, `failed`, `done`.
- Icons: `plus` `ellipsis` `checkmark` `checkmark.circle` `checkmark.circle.fill` `xmark`
  `chevron.left|right|up|down` `arrow.up|down|left|right` `arrow.clockwise`
  `arrowshape.turn.up.left` `person` `person.2` `person.3` `person.crop.circle`
  `person.badge.plus` `folder` `doc` `doc.text` `archivebox` `calendar` `clock` `bell` `bolt`
  `sparkles` `lightbulb` `pause` `play` `repeat` `trash` `pencil` `square.and.pencil`
  `square.and.arrow.up` `square.on.square` `gearshape` `link` `paperclip` `magnifyingglass`
  `line.3.horizontal.decrease` `list.bullet` `checklist` `tablecells` `bubble.left`
  `bubble.left.and.bubble.right` `at` `house` `globe` `lock` `eye` `pin` `exclamationmark.circle`
  `exclamationmark.triangle.fill` `questionmark.circle` `hand.raised` `circle`.
- `menu`: 1–12 items `{ title, icon?, destructive?, onPress }`, the platform's context menu on a
  long press, also offered to screen readers.

An `onPress` (a menu item's too) is exactly one of: `{ "task": "thr_…" }`; `{ "screen":
"/path?x=1" }`, one of this interface's screens (nothing without screens); `{ "page": { "path":
"/x" } }`, the tree's own plugin's page; `{ "url": "https://…" }`, https only, in the phone's
browser; or `{ "tool", "input"?, "form"? }`, a tool of the tree's own plugin called as the person,
writes included. A `form` (`{ "title", "submit"?, "fields": [{ "name", "label", "value"?,
"placeholder"?, "multiline"? }] }`) first asks for 1–6 text fields, whose answers overwrite the
same names in `input`; `name`s are identifiers (letters, digits, `_`, `-`), unique in the form.
`completed` reads the tree again; `refused` and `failed` say why; `unknown` says it may have
happened and reads again. The person's tap is the call's approval, so `approval: always()` does
not ask again; `pending` (the tool still waits on the person, such as for an account) shows
nothing: the ask reaches the person on its own.

A tree reaches only its own plugin (a screen can combine plugins), within 128 KiB and 500
elements.

Voice can open the current sidebar's labelled `screen` and `page` destinations. Give each
one a short, distinct title or accessibility label safe to share with the agent. The app
refreshes these choices with the tree. Long-press menus, external links, plugin calls and
forms stay with the person.

The phone reads the tree when first shown, on `ctx.opensteer.changed()`, when the plugin is turned
Off or On, removed or updated, after a reconnect, on pull to refresh, on opening with a tree over
30 seconds old, and after its tool actions settle; never on a timer, so call `changed()` whenever
the answer would change. It keeps the last tree meanwhile and while the Home is unreachable. When
the tool can't be read (plugin Off or gone, not a read, failed, timed out, no `tree`) it draws the
standard sidebar with one quiet line saying why.

The tree is plain JSON, so build it however reads best: object literals, small helper functions,
or JSX with a tiny runtime of your own: a `.tsx` file starting with
`/** @jsxImportSource ./phone */`, and a `phone/jsx-runtime.ts` exporting `jsx` and `jsxs` as
`(type, props) => (typeof type === "function" ? type(props) : { type, ...props })`, `Fragment`
as `(props) => props.children`, and `const Row = "Row"` and so on for the element names.

## Example

The plugin's own items above `Tasks`, which leaves their tasks out:

```ts
// The `sidebar` query returns sidebar(its own { thread, title, status }[]).
const form = { title: "Rename", submit: "Save", fields: [{ name: "title", label: "Title" }] };
export const sidebar = (items) => ({
  tree: [
    { type: "Tabs" },
    { type: "NeedsYou" },
    {
      type: "Section",
      title: "Clients",
      children: items.map(({ thread, title, status }) => ({
        type: "Row",
        title,
        status,
        onPress: { task: thread },
        menu: [
          { title: "Rename", icon: "pencil", onPress: { tool: "rename", input: { thread }, form } },
        ],
      })),
    },
    { type: "Tasks", exclude: items.map(({ thread }) => thread) },
    { type: "Done" },
  ],
});
```

`rename` is a mutation that calls `ctx.opensteer.changed()`.

## Screens

Static files with `index.html` at the root (or a bundler's output with `layout.json` copied in).
Every path without a file of its own is answered by `index.html`: route on `location` and load
assets by root-absolute URLs (`/app.js`). `window.opensteer` holds `plugins.call(pluginId, tool,
input?)` (any of the person's plugins, as the person, writes included; after `unknown`, read
before acting again), `plugins.onChanged(pluginId, listener)`, `ui.theme`, `ui.onTheme`, `--os-*`
CSS tokens, `ui.navigate({ screen } | { appId, path } | { taskId })`,
`ui.openLink(url)` and `ui.close()`. The phone takes one `ui` action per press, within about 1.5
seconds: call it straight from the tap's handler, not after an await, or it silently does nothing.
A screen has no storage, connection or Home tools. Only a screen opens a screen: a plugin's own
page can't.

## Stage a sidebar

A plugin's output is live. For changes to the current sidebar, use a separate plugin or new read tool that leaves the existing sidebar unchanged until the person switches. Keep older tools working for rollback.

Call `opensteer_command` with `type: "ui.publish"`, `platform: "mobile"`, `activate: false` and the folder's `path`
in Agent home (`ui/phone`). The Home checks `layout.json` (at most 16 KiB), calls the sidebar tool
once as the person, and refuses unless it completes with a `tree` from which nothing is left out,
listing each line to fix (`tree[2].children[0] (Row): …`). That is how you check a tree without a
phone; later values are not checked, and the phone leaves out what doesn't fit. Then
`opensteer_state` with `area: "ui"` lists the draft under `platforms.mobile.builds`. Screens need
the Home's page address (`https://<key>.<app host suffix>`), which the phone must resolve and
trust; a Home without one refuses them.

The person can review the provider, tool and included screens in **Settings → General → Interface** on a phone or computer. Switching changes all phones on the Home. It leaves desktop and web alone.
