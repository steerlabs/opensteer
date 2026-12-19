# What agents can use

You decide once, in Settings, and it holds for your own tasks, your automations
and every agent you connect. Each thing is set to one of three:

- **Allow.** Agents use it without asking.
- **Ask first.** The first time an agent needs it, Opensteer asks you. **Always
  allow** saves that one thing as Allow and the agent carries on. **Not now**
  saves nothing, and the agent may ask again another time.
- **Don't allow.** Agents can't use it and you aren't asked. The task says so,
  with a link to the setting.

## Devices

Each device starts from **Full access**, **Ask first** or **No access**. Full
access includes apps and plugins you add later. No access keeps your choices for
when you turn it back on. Your main computer is always in use, because tasks run
there.

Inside a device you can set things differently:

- **Computer Use** is seeing and controlling apps. Allow all apps, ask first,
  pick specific apps, or don't allow it. On Windows and Linux, agents share your
  pointer, so you allow each app separately.
- **Files and commands.** All files and commands, ask first, specific folders
  (read only, or read and change), or don't allow. With specific folders,
  commands are off and tasks run on your main computer instead. An app you allow
  can still open files outside those folders.
- **Plugins** that come with the device, such as Calendar, Contacts, Reminders
  and Messages. The Messages plugin and the Messages app are set separately.

Agents can also use Opensteer's own browser on a device. It is separate from
your Chrome.

## Plugins

A plugin can work through several devices or accounts, and each has its own
setting. Choose all tools, read-only tools, or specific tools. Read-only is the
plugin author's label for a tool, not something Opensteer can guarantee about an
outside service. Schedules and webhooks can't ask you, so they run only on what
you have allowed.

If a plugin can run on only one computer, installing it elsewhere moves it.
If you install a plugin on two computers, both follow the plugin's setting
until you change one. You can let an agent read from one computer and make
changes on the other. If the chosen computer is offline, the call waits for
you to try again on that computer.

Giving a connected agent a computer covers only the copies installed there.
Giving it the plugin covers every copy, within the limits you set for each.

## Connected agents

A connected agent gets **Everything I've allowed**, or **Selected access**, which
is only what you pick. It can never do more than you allow. Choose whether it
asks before each change with **Ask me** or **Don't ask**.

Your own tasks use the access mode you pick when you start them. In Supervised
and Auto-accept edits, Opensteer asks before each change a plugin, an app or a
browser script makes.

## After an update

Nothing is opened up. What was off becomes Ask first, a device that was off
becomes No access, a blocked app becomes Don't allow, and read-only stays
read-only. A computer that had Files off with Run tasks on stops running tasks
until you allow all its files and commands.
