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
  can still open files outside those folders. macOS keeps some folders from
  Opensteer until you turn on Full Disk Access. Agents that run commands can then
  also read Messages and other private files.
- **Plugins on this Mac** opens the list of plugins installed there.

**Reset** puts everything on a device back to what you picked for the device,
including what you chose for the plugins on it. It names all of that and asks you
first.

An iPhone lends its own things, each set in its row: **Screen**, **Photos**,
**Location**, **Calendar**, **Contacts** and **Reminders**. iOS asks you there for
each one the first time.

Agents can also use Opensteer's own browser on a computer. It is separate from
your Chrome.

## Plugins

**Settings › Plugins** lists everything you have installed, and says at the end of
each row whether it works or what it needs from you. **Add** opens the catalog. A
plugin that needs a Mac, such as Messages, Calendar, Contacts or Reminders, is
installed on the Mac you pick, and needs your OK in macOS for what it uses and
nothing more. Plugins from the catalog keep themselves up to date.

A plugin's page is the one place where you choose what agents can do with it. A
plugin can work through several computers or accounts, and each has its own
choice. Choose all tools, read-only tools, or specific tools. Read-only is the
plugin author's label for a tool, not something Opensteer can guarantee about an
outside service. Schedules and webhooks can't ask you, so they run only on what
you have allowed.

If you install a plugin on two computers, each has its own choice, and **Every
computer** sets them all to what you choose there. You can still change one
computer afterwards. Tools you choose for every computer are also a limit: each
computer, including one you add later, offers only what the limit leaves.
A plugin you add to another computer starts there with the strictest choice you
made for any computer it is on.
A computer set to Ask first makes its plugins ask too, unless you allow one there.
You can let an agent read from one computer and make changes on the other. If the
chosen computer is offline, the call waits for you to try again on that computer.
If a plugin can run on only one computer, installing it elsewhere moves it.

**Remove**, at the end of the page, takes the plugin off every computer it is on
and forgets what you chose for it. If you add it again, it starts fresh.
If you text Opensteer through iMessage, removing Messages stops that, and says so
first. The Messages plugin and the Messages app are separate: seeing and clicking
in the app is Computer Use.

Giving a connected agent a computer covers only the copies installed there.
Giving it the plugin covers every copy, within the limits you set for each.

## Your screen

Your agents can see which of your Opensteer apps are open, and the tab and task
on each. They can put a tab or task on one, beside whatever you have there. They
can tell that you are writing something, never what. An app holds one back while
a dialog is open or where it would interrupt your typing, and tells the agent.

An agent you connected with **Everything I've allowed** sees only a tab or task
it could already read. One with **Selected access** can show you such a tab or
task and sees nothing else of your screen.

## Connected agents

A connected agent gets **Everything I've allowed**, or **Selected access**, which
is only what you pick. It can never do more than you allow. The tools you pick for
an agent stay its own choice: limiting a plugin for everyone, or lifting that
limit, doesn't change them. Choose whether it asks before each change with **Ask
me** or **Don't ask**.

With **Tasks** on, an agent can start tasks on the computer where your agents
work. There they can reach everything on it, including your other agents' work
and sign-ins. Disconnecting ends the agent's access, but can't take back what it
has already copied or set up there.

A browser made for one agent isn't part of **Everything I've allowed** for the
others. In its own browser, an agent can work without asking, sending and buying
included. The switch for that browser says so before you turn it on.

A plugin that a connected agent makes can do no more than that agent, and loses
its access when you disconnect it. You can give such a plugin access of its own.
From then on, that agent asks you before it changes the plugin's code.

Your own tasks use the access mode you pick when you start them. In Supervised
and Auto-accept edits, Opensteer asks before each change a plugin, an app or a
browser script makes.

## After an update

Nothing is opened up. Messages, Calendar, Contacts and Reminders are now plugins,
with the choices you had made for them, and connected agents keep what you gave
them. Each is an app of its own to macOS, so each needs your OK there once
more. The older Opensteer Apple Data helper is removed.
