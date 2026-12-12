# Plugins and custom interfaces

A plugin can provide tools, data or a page. Its page can call the plugin's tools
and use a separate connection for other Opensteer features. Where sharing is
available, a link opens a [hosted copy](../deploy/hosted-apps/README.md) with
its own data. Changes at home appear there after you publish an update.

A custom interface changes how you use your Home. The browser and desktop share
a web build that runs as you. On a phone, a custom interface can supply a sidebar
and web screens. The sidebar calls its own plugin. Web screens use your session
and need a separate web origin. Navigation and the composer stay in the phone app.

## Returning to standard Opensteer

- In a browser, open `/?safe-mode=1` on your Home for this session.
- On a Mac, choose **View → Standard Opensteer**. **View → Reload Opensteer**
  loads the current interface again.
- On a phone, open **Settings → Interface** from the account footer.

## Compatibility

The Home [checks each build](../apps/host/src/ui/ui-updates.ts) against the
interface version and supported Host APIs. If a web build needs a rebuild,
Opensteer shows the standard interface and can start an update task. You can
also request an update in **Settings → Interface**.

Updates look for the editable source at `<Agent home>/ui/opensteer` on branch
`custom`. The Home stores the build, so a move may also require moving that
checkout. See the [build stamp](../scripts/interface-stamp.mjs) and
[command table](../packages/protocol/src/command-table.md).
