# Your Linux computer

Open **Settings → Account → Cloud Computer**. If your plan includes a personal
Ubuntu computer, review and approve setup at checkout. Opensteer starts and
connects it automatically. You can close the app while that happens. Wait for
**Running** before setting up AI. The computer has no public address and takes no
SSH key. You reach it through Opensteer.

Open **AI settings** on that computer or choose AI in a new task. Sign in
once for the AI account you want to use. You can use that account for tasks
on your Cloud Computer from any of your devices. Where signing in with your own
plan isn't available yet, Opensteer says so, and you can use an API key.
If you have several computers,
choose **Cloud Computer** for work you want to continue while your laptop is
asleep. You return to the same personal computer each time. Your projects,
installed apps and settings stay on disk when Linux stops.
Agents can run heavy commands on [extra computers](#extra-computers-for-heavy-work).

For internet traffic, a day is 30 GB, up and down together, and begins at
midnight UTC. At the limit your computer rests until the next day begins.
Your computer reaches the internet over TCP. Programs that need UDP, such
as WireGuard or mosh, don't connect from there.

The checkout page shows the time zone your computer’s clock starts in.
Opensteer uses your browser’s named zone when available and defaults to UTC.
A later sign-in from a different place won’t change the clock. Automations
keep their own time zones, including when you move from a Mac.

If your plan instead offers **Linux workspace** as an optional device,
follow [the separate setup steps](#add-linux-as-an-optional-device).

## Manage Linux from the web

Sign in to the Opensteer website with the account that owns your Cloud
Computer. Open **Opensteer Cloud Computer** and find **Power and access**
or **Linux workspace**. Use **Check status** to see the latest state. If
the connection request expired, review **Retry setup** in the desktop or
mobile app. For an optional Linux workspace, SSH setup is available in the
desktop app.

- Choose **Wake computer** after idle sleep or **Start computer** after a
  manual shutdown.
- To keep it off, save your work and choose **Shut down**. If it’s asleep,
  you can try waking it to save open work. Programs may have closed.
  Shutting down discards unsaved work, ends any extra computers, and disables
  automatic wake until you start the computer again. You can still open
  Opensteer and use your other devices.

Optional workspaces use **Start Linux**, **Stop Linux** and **Keep Linux stopped**.
Running time on an optional workspace can cost money.

## Move Opensteer from a Mac

Opensteer stays on your Mac until you switch. Your Cloud Computer has its own
row in **Devices**: choose **Switch** there whenever you like. Your files go
first, while you work. Then agents pause until the rest has moved. Keep the Mac
awake until the row says that your agents run on the Cloud Computer.

Your Mac stays connected as a device. Your tasks, schedules and watches move to
the Cloud Computer and go on there once it has connected. Those that work in a
folder outside Agent home stay on the Mac with that folder and need it awake.
Choose **Continue on** in such a task to go on without that folder. Sign in to your AI accounts on the Cloud
Computer. To go back, open the Mac in **Devices** and choose **Switch** beside
**Run your agents here**.

Opensteer moves your Agent home, including `AGENTS.md` and memory files,
to the computer the first time it connects. What your agents remember about you
is in those files; a personal manager, if you have one, keeps them in order. A
download or another move uses the current files there. If you stopped the computer manually, start
it before making a copy. If the destination folder already contains files,
Opensteer will wait for you to move them aside before finishing setup.

## Run an agent on Linux

Start a new task on your Cloud Computer. To choose a project, use a full
path such as `/home/opensteer/projects/example`. The Linux user can install
software with `sudo`. Treat shell and agent access as administrator access to
that machine.

## Add Linux as an optional device

Only use these steps if your Cloud Computer settings show **Linux workspace**
and **Set up and connect**. Review the access request and confirm. You can
skip SSH entirely. Choose **Linux workspace** as the computer for your task
once it appears in **Devices**. To sign in to an AI account on this device,
open **Settings → AI**, choose **Linux workspace** under **Work location**, and
use **AI accounts**. Tasks without a selected folder on this device use
`/home/opensteer/projects/workspace`.

You can change permissions or remove the device in **Devices**. Browser and
app access start off. The Home continues to use its existing cloud browser.
Computers and phones already connected to the Home keep their own permissions.
Linux can't reach files from another device just because you own both.

If the Home is still installing an update, wait for it to confirm support. You
can set up terminal access in the meantime. If you remove Linux from Devices
and want it back, use **Connect again** once it shows as disconnected.

Removing the device leaves Linux running. Once Linux confirms it has
disconnected and finished stopping agent work, normal idle checks resume.
A disconnected machine can keep running until then.
To turn it off now, save your work and choose **Shut down** (or **Stop Linux**
for an optional workspace) in **Settings → Account → Cloud Computer**.

## Connect from a terminal or T3 Code

This is for an optional Linux workspace. A personal computer takes no SSH key.
There, see [Use T3 Code on your Cloud Computer](#use-t3-code-on-your-cloud-computer).

1. On the desktop, add an Ed25519 SSH **public** key. The contents of
   `~/.ssh/id_ed25519.pub` are suitable. Keep the private key on your device.
   When you add your first key, the workspace gets a stable public address.
   Existing connections may reconnect. That address stays assigned through key
   changes and stops.
2. Copy the SSH command from Settings. Compare the server fingerprint before
   accepting it. If the fingerprint changes unexpectedly, stop and check.
3. For [T3 Code over SSH](https://t3.codes/docs/remote-access), copy the
   settings shown under **Connect T3 Code** to your computer's `~/.ssh/config`
   and use the supplied server key in `~/.ssh/known_hosts`. Add an SSH
   environment named `opensteer-linux` in T3 Code. Sign in to your coding tools
   on the Linux environment. If you have several keys, add
   `IdentityFile ~/.ssh/id_ed25519` and `IdentitiesOnly yes` under
   `Host opensteer-linux`. Use your own local key path if it differs.
   Only the public key ever goes in Opensteer.

Removing a public key prevents new logins once the change is applied. Stop
Linux to end existing connections. SSH access and the Opensteer device grant
are independent.

### Leave T3 Code running when your laptop disconnects

Run the T3 server on the Cloud Computer to keep working when your laptop
disconnects. Finish active turns before switching an existing server.
Open a terminal on Linux and run `t3 --version`. If the command is missing,
follow the [command-line install instructions](https://t3.codes/docs/install#command-line)
on that computer. Then start the [background service](https://t3.codes/docs/background-service)
with the default profile.

```sh
t3 service install
t3 service status
```

Reconnect to the same SSH environment in T3 Code. The service starts
automatically after a reboot. Keep the default local network setting.
You don't need to expose a T3 port. Work that depends on your laptop still
needs it online, and an approval can wait for your return.

**By default, a running service keeps Linux awake.**
Run `pcc sleep allow t3code.service` to let Linux sleep with the service
installed. T3 Code already holds a sleep inhibitor while agents work.
Leave **Keep awake while agents work** enabled and close unused SSH
sessions. A service you [allow to sleep](#leave-work-running) can be
interrupted whenever nothing else keeps the computer awake.

Wake the computer through Opensteer or [SSH wake](#wake-from-ssh-or-t3-code).
A direct T3 Connect request cannot wake it. Linux may restart the idle
service from disk. For uninterrupted access, use **Keep computer running**.
To remove the background service, finish active turns and run
`t3 service uninstall` on Linux. Your T3 data stays on disk.

### Wake from SSH or T3 Code

Ordinary SSH connections need Linux to be running. For a connected computer
that supports wake, you can opt in **one SSH key at a time**. Connections
using the shortcut, including automatic T3 Code reconnects, can wake Linux
after idle sleep and keep it running. A manual stop still
requires **Start computer** (or **Start Linux** for an optional workspace).

1. On a Mac or Linux computer with Python 3.8 or later and recent OpenSSH,
   load your key into your local SSH agent with `ssh-add ~/.ssh/id_ed25519`.
   Use `ssh-keygen -lf ~/.ssh/id_ed25519.pub` to check its fingerprint.
2. In desktop **Settings → Account → Cloud Computer**, wait for Linux to
   connect. Expand **Wake from SSH or T3 Code**. Choose **Allow SSH wake**
   for the matching fingerprint and review the permission.
3. Choose **Set up shortcut**. Download the helper into `~/.ssh/` under the
   exact name shown. Paste the supplied block into `~/.ssh/config` before
   any `Host *` defaults. Change both `.pub` paths if your key has another
   name. Keep the server key and strict host verification intact.
4. Try the SSH command shown with the shortcut. To use it in T3 Code, add
   the new host alias as an SSH environment. The SSH agent must also be
   available to T3 Code. If startup takes longer than your client allows,
   check the status in Settings and reconnect when Linux is ready.

The helper asks the [local SSH agent](https://man.openbsd.org/ssh-keygen)
to sign a short-lived request. It contains public connection details and
no Opensteer sign-in. [OpenSSH](https://man.openbsd.org/ssh_config) checks
the pinned server key before login. Your terminal connects directly to Linux.

The current shortcut uses `ProxyUseFdpass yes` on Mac and Linux. The helper
waits for wake, passes the connected socket to SSH and exits once SSH has it. This
lets clients with short SSH handshake timeouts connect on the first try.
If you have an older shortcut, replace both the helper and the matching
configuration block to use this behavior.

Choose **Turn off SSH wake** on desktop or mobile to disable a shortcut.
Open connections and ordinary SSH access remain available. Removing the
public key also withdraws wake permission. If you enable it again, replace
the old shortcut and helper with the new ones.

## Install an application

Your Linux workspace is an Ubuntu machine without a graphical desktop.
Use a terminal or ask an agent running **on Linux** to install command-line
tools, services and development dependencies. For example, connect over SSH
and install a terminal process viewer.

```sh
sudo apt-get update
sudo apt-get install htop
htop
```

Press `q` to exit. After a stop and start, run `htop` again. Installed
packages and your home directory stay on the disk. If the program needs
a window, use a local client that supports a remote server, as T3 Code does.
You can still select your Mac for work that needs its desktop.

### Free space on Ubuntu

If Ubuntu is nearly full, open **Settings → General → Diagnostics** while the computer
is awake. It shows how much room remains and up to three of the largest
folders in your Linux home directory. Their names stay out of problem reports.
In a terminal, use `df -h /` and `du -xh -d1 ~` to check for yourself.

Even if a scheduled task stopped for lack of space, send a message asking an
agent to show what you can clear. Ubuntu keeps a little space for your message.
Stop large writes first. Choose what to remove, then check the space again.
If a process running as root has also filled the system's reserved space,
even a restart or a new message can fail. Use an open terminal to free space
or make the disk larger if you can.

### Open a terminal, an editor or a dev server from your own devices

Ask an agent on your Cloud Computer to open a terminal or VS Code for you. It
installs a web terminal such as `ttyd` or an editor such as `code-server` and
publishes it as a [plugin](plugins-and-custom-ui.md) with a page. The page opens
in Opensteer on your computer and phone with your own sign-in. A program running
on the Cloud Computer can use an open terminal or editor as you, so have the agent
stop it when you no longer need it. Ask the same way to see a dev server that
runs there.

To use `ssh`, VS Code Remote or any port from your own terminal, ask the agent to
install a private network such as [Tailscale](https://tailscale.com/kb/1193/tailscale-ssh)
and open the sign-in link it gives you. An open connection keeps the computer
awake.

### Use T3 Code on your Cloud Computer

T3 Code runs beside Opensteer on your Cloud Computer, without SSH or a public
address. It uses the Claude Code and Codex installed there, and the same
sign-ins. Ask an agent on your Cloud Computer to do these steps, or run them in
a terminal page there.

```sh
curl -fsSL https://t3.codes/install.sh | sh
export PATH="$HOME/.local/bin:$PATH" XDG_RUNTIME_DIR="/run/user/$(id -u)"
t3 service install
t3 service protect --yes
t3 service restart
pcc sleep allow t3code.service
```

Without the last command the computer never sleeps. Then connect it to your
[T3 account](https://t3.codes/docs/remote-access). Use your own address there:

```sh
t3 connect --for you@example.com
```

It prints a code. On a device where you use T3 Code, choose **Add machine** only
if it shows the same code.

To open web pages in T3 Code on this computer, open one tab there first. Then
run the setup once:

```sh
sudo "$(command -v t3)" browser setup --base-dir ~/.t3
```

- **While T3 Code's agents work, the computer stays awake.** It can sleep a few
  minutes after the last one is done.
- **An open terminal in T3 Code keeps it awake.** Close terminals you no longer
  need.
- **T3 Code's browser keeps it awake, even after you close its last tab.** To let
  the computer sleep with it, run these two commands once. The second one also
  covers any other Chromium you start there. While T3 Code's agents work, the
  computer stays awake all the same.

  ```sh
  pcc sleep allow 't3code-preview-browser-*.scope'
  pcc sleep allow 'app-org.chromium.Chromium-*.scope'
  ```

- **T3 Code can't wake the computer.** While it sleeps, T3 Code shows it as
  reconnecting. Choose **Wake computer** in Opensteer. T3 Code then reconnects
  by itself.

## Leave work running

Closing a laptop leaves Opensteer online. Run long terminal commands in
`tmux` or a service so closing SSH doesn't end them. An open terminal, active
agent, extra computer or background program can keep Linux awake. Use
**Keep computer running** (**Keep Linux running** on an optional workspace)
for a service that must remain available, including system services running
under another account.

If Linux stays on longer than you expect, check the power settings
or check the Account website. Supported workspaces can report an open SSH
connection, a running program or a Docker container. Disconnect any unused
T3 Code and terminal sessions. Linux sends only a category for this status, and
for a program its plain name, such as `node` or “T3 Code’s terminal”.
Command lines and project paths stay on the machine.
If Opensteer cannot confirm Linux is idle, it leaves the machine running.
Save your work before stopping it manually.

Linux starts the `opensteer` user service manager at boot, even without an SSH
login. Keep a long-running app in a systemd user service with an appropriate
restart policy. For a service you installed as `my-app.service`, a terminal
or agent can run the following commands.

```sh
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
systemctl --user daemon-reload
systemctl --user enable --now my-app.service
systemctl --user is-active my-app.service
```

A service that a task set up appears in **Settings → Devices** under **Kept
running**, with its folder, its port and its task. It goes on when the task is
Done. You can stop it there, and it ends when the agent that worked in that task
loses its access.

Run `systemctl --user disable --now my-app.service` to stop it and remove it
from startup. Keep your app's progress on disk so it can resume after a restart.

A program can hold a sleep inhibitor with `systemd-inhibit` or
`pcc keep-awake`. For example, `pcc keep-awake -- npm test` keeps the
computer awake until the tests finish. Use `pcc keep-awake --for 2h`
to keep it awake for two hours.

Run `pcc sleep allow <unit>` for an installed service that can be interrupted
at any time, such as `pcc sleep allow my-app.service`. The service can still
hold a sleep inhibitor while it works. A request to its port cannot wake
the computer. If a program names its units anew each time, give a beginning of
at least 8 characters and one `*` before the suffix, in quotes:
`pcc sleep allow 'my-editor-*.scope'`. Check your choices with
`pcc sleep status` and use `pcc sleep keep <unit>` to withdraw permission.

Your saved files stay. If Linux resumes from memory, a service can continue
where it left off. Its own timers can pause during sleep. If Linux starts
from disk instead, you may need to restart the service.

After an idle stop, messages in existing Linux tasks, queued automation
programs and active watches can wake the connected device. Resuming a
watch on Linux can wake it. Pause the watch to let Linux
sleep again once everything else finishes.

For a new task, pick your Cloud Computer. On mobile, open the picker in
**+**.

- Opening a task that runs on it wakes the computer, so that it is up by the
  time you send. So does **New task** with the computer picked, on a phone
  once you tap the text box. If you only look, it can sleep again after the
  usual quiet minutes. A task you send before it is up waits in the queue and
  starts once the computer connects, so you can close the app.
- An app or page that comes back by itself, after a restart or a reload, wakes
  nothing. Returning to a task on your phone also lets it sleep. Clicking or
  tapping the message box wakes the computer, even in a task left open. If you
  go straight to typing, your first letter wakes it.
- Opening a file that is on the computer wakes it as well.
- To start the computer without a task, choose **Wake computer**. For an
  optional Linux workspace, choose **Wake Linux**. If the computer is shown
  as offline rather than asleep, wake it before you send.

Agents can wake it too: a connected agent that may create
tasks on it, an agent that hands work to it, an agent's SSH connection from
another of your computers, and an agent's call to a plugin whose server runs
on it. SSH connections and plugin calls wait up to three minutes for the
computer. Opensteer keeps asking for the wake while work waits, every 30
seconds once the request was accepted.

After a manual stop nothing wakes it. A task sent before the stop waits until
you start the computer, and new ones are refused until then.

For SSH or T3 Code without a [wake shortcut](#wake-from-ssh-or-t3-code),
or after a manual stop, choose **Wake computer** or **Start computer** in
**Settings → Account → Cloud Computer** in the desktop or mobile app or
[manage Linux from the web](#manage-linux-from-the-web).

After an idle period, supported machines can sleep with their memory
intact. Save your work to disk. Linux can restart from disk instead,
including after an update, a change to SSH keys or a long time asleep.
If Opensteer itself is put to rest, your saved files stay, but you may
need to reopen programs when you return.

Choose **Shut down** (or **Keep Linux stopped** on an optional workspace)
to turn a sleeping machine fully off without waking it. This discards work
held only in memory. Tasks assigned to Linux wait until you start it again.
Tasks on your other devices can still run.

A manual stop closes programs and keeps Linux stopped until you start it.
Stopping preserves files on disk. It doesn't preserve processes in memory.
If you move Opensteer to another computer, we keep the Linux disk for at least
30 days. After that we can delete it. If you delete the Cloud Computer yourself,
you also delete its Linux disk.

## Extra computers for heavy work

A test suite, a large build or a type check can use every processor. Agents
send such a command away with `pcc run -- <command>`. It gets a temporary
computer of its own and works on a copy of the project, with its installed
packages. You can use the same command yourself. The command can read the
rest of your home but cannot reach servers or databases on your computer.
Name each input in `/tmp` on the command line.

The command returns no files unless you name them. To keep a build, use
`pcc run --bring dist -- npm run build`. Repeat `--bring PATH` before `--`
for each output in the project or `/tmp`. A folder comes back whole, including
unchanged files. Each path is replaced separately. An interruption can leave
some paths updated and others unchanged. Check the messages for each path
even when the command exits with an error. The command names the previous
versions it saved. Review those backups and remove them when you no longer
need them. Once the worker copy is gone you cannot request more files from it.

Extra computers are included up to a limit a day. If you see **At most a day**,
you can change it there, in Opensteer on your Mac or PC (**Settings → Account → Cloud
Computer**) or on the Cloud Computer page of the Opensteer website, which also
works on a phone. An agent sees with `pcc status` what is left of it, and
cannot change it.

When `pcc run` gets no extra computer, it
starts nothing and returns 75. Agents then run the command on your own computer,
one heavy command at a time. When the command itself exits 75, `pcc run`
reports its status and returns 255.

If `pcc run --help` doesn't list `--bring`, your computer still has older tools
that work differently. Restart it once and check again.

The computer itself has a size, too. It wishes a larger one once its memory
or its processors ran short, and a smaller one after quiet days. You or an
agent can wish one with `pcc size big` or `pcc size small`. Every stop takes
the wished size, also yours, and so does a moment in which nothing runs
there, unless you keep the computer running. Nothing is stopped for it. In the
same two places you see the size and its price, and **Restart now** changes it
at once. On your Mac or PC it first names what that ends.
The phone app shows the size and has **Restart now** too.
Files stay, tasks at work go on by themselves, and programs left running end
and are named to their tasks. More than 32 GB needs **May grow big**.

If you or an agent know a command needs at least 32 GiB of memory, use
`pcc run --memory-gib 32 -- <command>`. Check `pcc run --help` for this option
on older computers. Only the command waits. Your computer stays up and other
work continues. The number is the minimum installed memory, including what
the operating system uses. The command reports the size it gets.

`pcc status` shows the sizes available for a new command. On a computer
offering 8 and 32 GiB, a light serial job such as compiling one source file
can cost less with `pcc run --memory-gib 8 -- <command>`. It gets two CPUs
instead of eight on a new 8 GiB computer. A ready computer kept from an
earlier command may be larger. Omit the option for the usual size. Both
sizes count as one computer against your limit. A 64 GiB computer counts
as two.

If Linux kills a process for lack of memory during the command, the worker
reports it when it can. Exit 137 alone can have other causes. Check the
result before running the command again with more memory or fewer parallel jobs.

If the request cannot be met or the project cannot be copied, the command
doesn't start here. A refusal shows the current choices when available.
If a connection drops during the command, check what happened before trying
again. The command may already have changed something elsewhere.

After an ordinary run its temporary computer usually stays for about two
minutes, so your next commands can start at once. Of several that worked
together, each stays. One ordered for a memory request ends with its command.

On a new Cloud Computer this is on. Turn it off or on in **Settings → Account →
Cloud Computer** with **Extra computers for heavy work**. While it is off,
`pcc run` starts nothing and returns 75, and heavy commands run on your computer.

Turning it off, or shutting down your computer, ends the commands still running
there. Files that already came back stay, and files left there are lost. What a
command did elsewhere is not undone.

A temporary computer belongs to you alone. Commands there can read your
files and sign-ins like programs running here. Choose which files to bring
back with care.
