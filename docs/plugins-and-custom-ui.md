# Plugins and custom interfaces

A plugin can provide tools, data or a page. Its page can call the plugin's tools
and use a separate connection for other Opensteer features. Where sharing is
available, a link opens a [hosted copy](../deploy/hosted-apps/README.md) with
its own data. Changes at home appear there after you publish an update.

A custom interface changes how you use Opensteer. The browser and desktop share
a web build that runs as you. On a phone, a custom interface can supply a sidebar
and web screens. The sidebar calls its own plugin. Web screens use your session
and need a separate web origin. Navigation and the composer stay in the phone app.

## Building a plugin

A [new sandbox plugin](../apps/runner/agent-skills/skills/plugins/references/plugin-format.md)
uses TypeScript with `apps` 2.0.0-next.4 and Effect 4.1.6. It exports an Effect
Layer named `app`. For a page, add a [pages part](../apps/runner/agent-skills/skills/plugins/references/writing-a-plugin.md#pages-part)
to the same plugin. Existing plugins keep their format when you update them.
The [classic reference](../apps/runner/agent-skills/skills/plugins/references/plugin-format-classic.md)
covers plugins written with `defineApp`.

An agent can [try a draft](../apps/runner/agent-skills/skills/plugins/references/plugin-testing.md)
with fake accounts and temporary storage on the Home. Network access is off by
default. In Auto or Full access, the agent can explicitly allow public network
requests. Changes to outside services can outlive the draft.

## Try a custom interface (Beta)

Ask an agent in a regular task to change Opensteer. The first time, the agent should
ask whether you want a preview. You can keep using your current interface while it
works. Review the proposal in the task or in **Settings → General → Interface**.
Applying a web build selects it for desktop and web on this Home and opens it in
the current window. A phone change applies to all phones on this Home independently.

Settings and the desktop View menu use the same selection for this Home. When
**Interface** says **Standard here**, the row explains what happened on this device.
Choose **Back to Custom** to leave a built-in page or **Leave safe mode** in a
browser. Neither action changes the Home.

A web preview is a sample screenshot supplied by the author. The preview window
does not run the proposed code. Only apply code you trust. It can read your
conversations and use desktop controls as you. The phone review identifies the
plugin, sidebar tool and any included screens. A plugin supplies live content,
so that content can change later.

## When Opensteer updates

A compatible build stays active. If the [compatibility check](../apps/host/src/ui/ui-updates.ts)
fails, Standard opens and the selection is saved. No agent starts automatically.

Choose **Start update task** to immediately open a task on your main computer with
your default AI account. **Edit request** lets you change the instructions first.
Your current composer draft is separate. You can reply or stop work in the task.
If the agent needs a design decision, answer there or in Needs you.

The agent works on a separate copy, even for a clean update. Review the new build
and choose **Apply update** to switch. You can leave the preview for later or ask
for changes in the task. Failure or cancellation leaves the current selection alone.

If the Home saves the change but the window can’t open it,
**Try again here** retries the download without applying the update a second time.
If a version fails to start, this computer skips that version on future launches
until you try it again or the Home selects a different version.
Settings offers **Undo update** when the preceding build still works, as well as
recent saved versions.

## Returning to Standard

- Choose **Use Standard for this Home** in Interface settings or **View → Use
  Standard Interface…** on desktop. Confirm to change desktop and web for this
  Home. The phone sidebar has its own setting.
- To reset the sidebar on all your connected phones, choose **Use standard interface**
  on your phone and confirm **Use Standard on all phones**.
- The desktop menu works even when a custom interface stops responding. After
  confirmation, Standard opens immediately. If the Home is unreachable, the Mac
  stays in Standard for that version. Retry in Settings when connected.
- To return, choose **Restore Custom Interface…** in View or Interface settings.
  Review the saved version and confirm. The Home keeps the version you left
  through cleanup. Restore requires a compatible version and a connected publisher.
- **View → Interface Settings…** opens the built-in settings page directly, even
  when the custom interface has no settings link.
- For this browser session, visit `/?safe-mode=1` on your Home. Use `/?safe-mode=0`
  to leave safe mode.

Keep the editable repository in `<Agent home>/ui/opensteer`, including the commits
used for saved versions. Opensteer stores the compiled build and a [source reference](../scripts/interface-stamp.mjs).
Back up the checkout separately when moving computers. See the [build instructions](../apps/runner/agent-skills/skills/interface/references/web.md)
and [command table](../packages/protocol/src/command-table.md).
