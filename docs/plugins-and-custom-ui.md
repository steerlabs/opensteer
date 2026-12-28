# Plugins and custom interfaces

A plugin can provide tools, data or a page. Its page can call the plugin's tools
and use a separate connection for other Opensteer features. Where sharing is
available, a link opens a cloud copy with its own data.

Switching versions keeps your local data. If a shared plugin’s active version
has a shareable page, Opensteer can publish it to existing links automatically,
even after a rollback. Links can still show the previous page if the new one
can’t be shared or fails to publish.

An update can clear files saved on a cloud server. Persistent storage covers
only files in `./data`. Publishing a version without persistent storage, even
during a rollback, can detach the disk. While it’s detached, saved files are
unavailable and new files are temporary.

A custom interface changes how you use Opensteer. The browser and desktop share
a web build that runs as you. On a phone, a custom interface can supply a sidebar
and web screens. The sidebar calls its own plugin. Web screens use your session
and need a separate web origin. Navigation and the composer stay in the phone app.

An agent working in your Home can ask you to use a specific interface build.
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
A version of a plugin that an agent wrote shows the tools of an **Ask first**
account only once you allow that account.
Access follows the saved account when you rename or reconnect it. Check the
provider identity when reconnecting.

These settings apply to accounts a plugin uses on your behalf. A plugin can
also have its own account or run a server on your computers. A server that is
a program runs only where **Run tasks here** is on; a Mac app from the catalog
doesn't need it. A plugin can run on several computers,
each with its own settings, secrets and data. A server that Opensteer starts on a port
or that works with a sandbox runs on one computer at a time. Installing it
on another computer moves it there.

Offline computers can update when they reconnect. A computer that can’t
install the chosen version may keep running a different one.

Removing one copy leaves the others installed. Removing the whole plugin
applies to every computer. Opensteer tries to delete the data it manages for
each copy you remove. This can include data from earlier versions on computers
the plugin no longer lists. Opensteer leaves an independent server’s own
files alone.

Opensteer can’t delete files on an offline computer until it reconnects.
Files may remain afterward if the computer doesn’t support deletion.
You may need to wait for deletion to finish before reinstalling.

## Updating an existing Home

Installed plugins keep their versions, links and access settings. Existing
account names stay as they are until you edit them. Update Opensteer on every
device: an app and a Home that are too far apart say which one to update, with a
button that does it. Removing a plugin from a connection and adding it back
creates a fresh grant.

For a rollback, restore the matching [pre-update backup](releases.md#personal-database-snapshots).
An older Home will refuse a database that has already been migrated.

## Limit model selection

In AI settings, open **Model access** to allow whole providers or individual
models. A provider includes future models. Opensteer checks these choices
when starting work and choosing a fallback. Existing runs keep their model.
A program running on your computer may still contact other services. Use
the computer and agent runtime controls to manage that access.

## Use a custom interface

Ask an agent in a task to change Opensteer. Choose **Use this interface** on the request to switch desktop and web together. Only use code you trust. It can read your data and act as you. A phone sidebar has its own selection and confirmation on the phone.

Your window switches immediately. Other windows switch when hidden or reopened. Disconnecting an agent behind a build removes that selection immediately. Sign-in, recovery and agent consent use Standard. An older desktop app that lacks a required bridge feature also stays on Standard.

Choose **Use Standard** in General → Interface or the desktop View menu. **Use Custom** returns to the last compatible choice. If the main computer is asleep, the desktop can use its cached copy or switch locally to Standard until you can confirm the change. If a build fails to start, retry in Interface settings. In a browser, open `/?safe-mode=1` to force Standard for this session.

## Updates

When the Home changes release, the main computer merges that release into the saved source in a separate copy and builds it. A successful update offers **Undo**, which skips that release. If the source is missing, the merge conflicts or the build fails, **Open task** prepares a message for you to send.

Keep the [source checkout](../apps/runner/agent-skills/skills/interface/references/web.md) in Agent home at `ui/opensteer`. Automatic merge commits are retained as `ui/updates/<commit>.bundle`. When a merge doesn't build, `<commit>.log` beside it holds what the build printed. Back up both when moving computers.
