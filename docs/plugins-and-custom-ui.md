# Plugins and custom interfaces

A plugin can provide tools, data or a page. Its page can call the plugin's tools
and use a separate connection for other Opensteer features. Where sharing is
available, a link opens a hosted copy with
its own data. Changes at home appear there after you publish an update.

A custom interface changes how you use Opensteer. The browser and desktop share
a web build that runs as you. On a phone, a custom interface can supply a sidebar
and web screens. The sidebar calls its own plugin. Web screens use your session
and need a separate web origin. Navigation and the composer stay in the phone app.

An agent working in your Home can ask you to review a specific interface build.
You decide whether to apply it. The request completes when that build is active.
If it becomes unavailable or another selection replaces the one you were
reviewing, the request closes and the agent can check the current builds.

## Name an account and choose who can use it

In **Plugins**, open a plugin and choose **Edit** beside a connected account.
You can also open **Connected accounts** to edit a saved account. Give it a
name like “Work” and an optional description. The change appears everywhere
that account is linked in Opensteer. Your calendar names in Google stay the
same. Agents with Home-wide access can use `plugins.account.update`. Sharing a
plugin with an agent lets it use the account within the access you grant.
Even write access through that plugin leaves the shared name and description
under your control.

Installing a plugin, sharing it with a connected agent and linking an account
are separate choices. A link request opens the plugin's current account review.
Connecting the account from **Plugins** also completes the request. Linking
keeps the agent's existing access limits.

Each account has its own setting: **Allow**, **Ask first** or **Don't allow**,
with all its tools, read-only tools or specific ones. See
[What agents can use](what-agents-can-use.md). A connected agent can be given
less. Delegated work keeps the limits of both the parent and the delegate.
Access follows the saved account when you rename or reconnect it. Check the
provider identity when reconnecting.

These settings apply to accounts a plugin uses on your behalf. A plugin can
also have its own account or run a server on your computers. A server runs
only where **Run tasks here** is on. A plugin can run on several computers,
each with its own settings, secrets and data. A server that Opensteer starts on a port
or that works with a sandbox runs on one computer at a time. Installing it
on another computer moves it there.

When you publish an update, offline computers catch up when they reconnect.
Removing an installation deletes the plugin's data on that computer. Other
computers keep their copies.

## Updating an existing Home

Installed plugins keep their versions, links and access settings. Existing
account names stay as they are until you edit them. You can keep using an
older app with an updated Home. Update both to see the new controls. An
older app leaves account selections in place when you edit other permissions.
Removing a plugin from a connection and adding it back creates a fresh grant.

For a rollback, restore the matching [pre-update backup](releases.md#personal-database-snapshots).
An older Home will refuse a database that has already been migrated.

## Limit model selection

In AI settings, open **Model access** to allow whole providers or individual
models. A provider includes future models. Opensteer checks these choices
when starting work and choosing a fallback. Existing runs keep their model.
A program running on your computer may still contact other services. Use
the computer and agent runtime controls to manage that access.

## Try a custom interface (Beta)

Ask an agent in a regular task to change Opensteer. The first time, the agent should
ask whether you want a preview. You can keep using your current interface while it
works. Review the proposal in the task or in **Settings → General → Interface**.
Applying a web build selects it for desktop and web and opens it in the current
window. The phone sidebar has a separate setting for all your connected phones.

Settings and the desktop View menu share one selection. When
**Interface** says **Standard here**, the row explains what happened on this device.
Choose **Back to Custom** to leave a built-in page or **Leave safe mode** in a
browser. Neither action changes the shared selection.

A web preview is a sample screenshot supplied by the author. The preview window
does not run the proposed code. Only apply code you trust. It can read your
conversations and use desktop controls as you. On Mac, it can display the floating
[Point and Ask](point.md) prompt and read selections before you send them. You can
turn Point off in **File → Point Settings**. The phone review identifies the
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

If Opensteer saves your choice but the window can’t open it,
**Try again here** retries the download without applying the update a second time.
If a version fails to start, this computer skips that version on future launches
until you try it again or select a different version.
Settings offers **Undo update** when the preceding build still works, as well as
recent saved versions.

## Returning to Standard

- Choose **Use Standard on desktop and web** in Interface settings or **View → Use
  Standard Interface…** on desktop. Confirm to switch both. Your phone sidebar
  stays the same.
- To reset the sidebar on all your connected phones, choose **Use standard interface**
  on your phone and confirm **Use Standard on all phones**.
- The desktop menu works even when a custom interface stops responding. After
  confirmation, Standard opens immediately. If your main computer is unreachable, the Mac
  stays in Standard for that version. Retry in Settings when connected.
- To return, choose **Restore Custom Interface…** in View or Interface settings.
  Review the saved version and confirm. Opensteer keeps the version you left
  through cleanup. Restore requires a compatible version and a connected publisher.
- **View → Interface Settings…** opens the built-in settings page directly, even
  when the custom interface has no settings link.
- For this browser session, visit `/?safe-mode=1` at your Opensteer address. Use `/?safe-mode=0`
  to leave safe mode.

Keep the editable repository in `<Agent home>/ui/opensteer`, including the commits
used for saved versions. Opensteer stores the compiled build and a [source reference](../scripts/interface-stamp.mjs).
Back up the checkout separately when moving computers. See the [build instructions](../apps/runner/agent-skills/skills/interface/references/web.md)
and [command table](../packages/protocol/src/command-table.md).
