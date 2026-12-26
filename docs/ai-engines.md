# AI engines

Engine sign-ins belong to the computer running the task. When you use an existing
Codex, Claude, Cursor or GitHub Copilot sign-in, Opensteer uses that computer's
installed CLI.
If every installed copy of Codex is too old, Opensteer can use its bundled
copy with your existing sign-in. Settings shows which copy is in use.

## When an agent asks you to sign in

Open the request in its task. It names the account and computer.
For Muse Code, choose **Sign in**, then **Copy code and open browser** and
finish signing in with Meta. The code and verification page stay in the
sign-in screen. You can also start from **Settings → AI** for that account.

Closing the screen leaves an existing account's sign-in attempt running.
Reopen it to continue, or cancel the attempt explicitly. If the code expires,
you can try again from the same request. The Home checks the account on the
computer and reports completion once it observes the sign-in. Starting the
attempt alone leaves the request pending.

If the provider says an account is signed out, dismissing the warning or
switching a task to another engine leaves that account marked as signed out.
Opensteer clears the warning when it sees a successful sign-in, a later
successful run on the account, or the engine change from requiring sign-in
to ready.

The [engine catalog](../packages/core/src/harness-catalog.ts) lists supported
features. See `pnpm engines --help` for versions and model checks.

[Voice](voice.md) explains which engines can take calls and how the agent
can use other engines for delegated work.

Pick an AI in the composer and send. The message runs on what you picked, and
the task stays on it. Nothing asks you to confirm, and picking alone changes
nothing for messages that are already waiting on another account. A reply in
progress finishes on the AI it started with. A waiting message says which AI it
switches to when that differs.

A new task starts on the model you set for new tasks, or else on the one you chose
last on that computer. If its account can't run now, the button keeps its name and
says what is missing, such as **Sign in**. Opensteer never puts another AI in its
place: that is yours to pick, for this task and for what agents start for you.
Where you have chosen nothing yet, a new task starts on an account of yours that is
signed in on that computer. Opensteer starts on a free model by itself only while
you have no AI account of your own on any computer and never chose one.

If the engine you pick cannot run in the task's access mode, its row and the
button name the mode it will use, such as **Muse · Supervised**. It is the
strictest mode that engine has, never a wider one than the task's. An account or
model that cannot run now is greyed out with the reason.

If a message fails, send another: the task continues in the same session, or in
a new one that carries over earlier messages when the engine cannot resume it.

When a message changes the engine, a new session starts with the earlier
messages. When space is limited, Opensteer keeps recent requests and replies and
the opening request in the available history when they fit. The conversation
marks the place in one line. **Clear context for the next message** leaves
earlier messages out and keeps the transcript.

A message sent during a reply joins it when the engine allows that, and is
queued otherwise. Command-Return (Control-Enter on Windows and Linux) or the
menu beside Send queues it. On a phone, hold Send or use the **+** menu.

## Your AI accounts

**Settings → AI** shows one computer at a time. With several computers, choose
one at the top of the page. With many, that becomes one button that opens a list
you can search. An amber dot on it means another computer has an account to sign
in to.

On the web and desktop, accounts are listed in three groups:

- **Connected** accounts are ready to use. If a provider ended a sign-in, its
  account stays here, marked **Sign-in expired**, with **Sign in again**.
- **Needs sign-in** lists accounts nobody has signed in to yet.
- **Available** lists engines and local model servers the computer could use.
  Choose **Install**, **How to install**, or **Connect**.

Open an account to see its usage, version and models, to turn it off, or to
change its name and color. The phone app shows the same accounts under each
engine, with their usage and models in place.

To switch a working account to another login, or to renew it before it expires,
choose **Sign in again** from the account's menu. The choice appears for accounts
whose engine lets Opensteer start a sign-in.

## Your engine, as you set it up

An engine you signed in to yourself runs in Opensteer the way it runs in your
terminal: with its own settings, instruction files such as `CLAUDE.md` or
`~/.codex/AGENTS.md`, MCP servers, skills, hooks and permission rules. Opensteer
adds its tools, a short note about itself, and Agent home's `AGENTS.md`. It
removes nothing.

A task's access mode sets the engine's own permission and sandbox mode. Rules
you already saved in the engine, such as "always allow", still apply.

An account you added inside Opensteer keeps its own engine home, so it starts
without the settings of your terminal's account.

### Its MCP servers

For Claude, Codex, OpenCode, Grok, Muse Code and fx, open the account in
**Settings → AI**, then **MCP servers**, to see the servers that engine loads. On
the phone, it's in the account's menu. Opening the list starts the servers for a
moment to check them.

- The switch leaves a server out of tasks in Opensteer. Your terminal and the
  engine's own configuration stay as they are. A change applies from each task's
  next message.
- **Sign in** opens the service's page. The engine keeps the sign-in on that
  computer, so your terminal has it too.
- **Try again** checks a server that couldn't start.

Some servers show **Always on**, because the engine can't leave them out of one
task: all of them in Grok, Muse Code and fx, and in Codex those a Codex plugin
added. Muse Code doesn't say when a server couldn't start.

Other accounts have no such list. Cursor keeps a server's sign-in and switch with
each project folder, and an account with a private setup of its own doesn't load
your servers. Servers set up for a single project aren't listed either. To give a
tool to every engine at once, [add it as a plugin](plugins-and-custom-ui.md).

## Keeping engines current

In **Settings → AI**, choose the computer that runs your tasks, then open an
account to see its engine's version. An update also shows in the list.

- **Update available** shows the new version with **Update**. Finish active
  tasks and sign-ins for that engine first. An update changes the CLI that other
  apps and your terminal may also use.
- **Check for updates** appears for an engine that has no release to compare
  with, such as Cursor. The engine's own updater does the check.
- **How to update** appears for a copy that another tool installed, such as
  Homebrew. It shows the command to run on that computer.
- Opensteer checks the version again after an update. If the version is wrong,
  the engine shows **Update failed** with **Try again** and, when one is
  available, a command you can copy.
- **Included with Opensteer** identifies the bundled copies of Codex, OpenCode
  and Pi. Update Opensteer to refresh them. If you also installed Codex yourself,
  the status line shows your copy, and **Update** changes the copy your terminal
  uses.

**Update engines automatically** is one switch for the whole computer. It covers
each engine that Opensteer can keep current there: copies from package managers
that can install an exact release. The switch is off by default, and on from the
start on a Cloud Computer. When it is on, the computer waits until it has seen
the same release for 24 hours and no agent is working. If an update fails, or the
new version does not start, the computer keeps the version from before and tries
once more after a day. Offline checks keep the wait and the retry count. You can
still update manually. The switch appears only after that computer and your Home
run a version of Opensteer with this setting. Earlier versions had a switch for
each engine, and those settings don't carry over, so turn the new switch on again
if you used them.

- Opensteer downloads Antigravity when you add the first account on a computer
  and checks for updates daily.
  It verifies the download and starts the new version to check its ACP connection
  before switching. A failed check leaves the working copy available. Google
  provides builds for macOS, Windows and Linux on x64 and arm64. Once installed,
  Antigravity offers only sign-in methods supported by that release. If support
  changes, existing accounts remain listed with an explanation.

## Finding new models

Opensteer asks each engine which models your account can use. If you update a
CLI in your terminal, Opensteer requests a fresh model list for the accounts
that use it when it detects the version change. To check sooner, refresh the
account in **Settings → AI**. For bundled engines, a new model may require
an Opensteer update. Access also depends on your provider and plan.

Model names and version hints come from a reviewed subset of
[T3 Code’s model data](https://github.com/pingdotgg/t3code). Opensteer keeps a
local copy so an offline check never prevents model discovery.

## GitHub Copilot

Opensteer runs the [Copilot CLI](https://docs.github.com/copilot/how-tos/copilot-cli)
installed on the computer that runs the task.

1. In **Settings → AI**, select that computer. Under **GitHub Copilot**, choose
   **Install**. On Windows, install the CLI yourself.
2. If you already use Copilot in the terminal, the account is ready. Copilot also uses the
   GitHub CLI's (`gh`) sign-in when that account has a Copilot plan. Otherwise choose
   **Sign in** and enter the code on GitHub.

**Signing in**

- Copilot keeps its sign-in in the computer's keychain, and your terminal uses the same
  one. A Linux computer without a keychain can keep it unencrypted in `~/.copilot` instead:
  choose **Sign in with GitHub, kept unencrypted**.
- **Sign out** also signs out Copilot in your terminal. It isn't offered while Copilot
  uses the `gh` sign-in: run `gh auth logout` for that.
- To use a second GitHub account, choose **Add account** and paste a fine-grained token
  with the **Copilot Requests** permission. That account uses only its token.
- For GitHub Enterprise Cloud on your company's own `ghe.com` address, sign in with
  `copilot login` in the terminal.
- Opensteer never hands Copilot a `GH_TOKEN` or `GITHUB_TOKEN` from your environment.

**Models**

- Models come from your plan, and those your company turned off are left out. Where the
  larger context window costs more per token, Copilot uses it only when you choose it.
- Models you added to the CLI's `providers.json` are listed too, and need no GitHub account.

**Access**

- **Supervised** asks before edits and commands. Copilot reads the task's folders, and runs
  commands it considers read-only, without asking.
- **Accept edits** allows edits inside the task's folders and asks about the rest.
- **Auto** lets Copilot review its own actions and asks about those it is unsure of.
- **Full access** doesn't ask, except where Copilot always does.
- If your company manages Copilot, its rules apply in every mode. When it turns off Full
  access or Auto, Copilot asks before each action instead.
- A project's own hooks, language servers and the MCP servers in its agent files run with
  Full access, or when you trusted the repository in the Copilot CLI.

**During a task**

- A message you send during a reply joins it. If a command is running, Copilot moves it to
  the background and lets it finish.
- When a command left running ends, the task continues by itself.
- `/compact`, `/review`, `/security-review`, `/research`, `/rubber-duck`, `/init` and your
  Copilot skills work as they do in the CLI.
- Close a conversation in the Copilot CLI before you continue it in Opensteer.

A computer without the CLI can still use a Copilot plan through Pi: add a **GitHub Copilot**
account under **Pi**. Accounts that run Copilot from the ACP Registry keep working, with
their tasks. The engine above doesn't take over their conversations, so start new tasks on it.

## ACP Registry and local commands

The [ACP Registry](https://agentclientprotocol.com/get-started/registry) lists third-party agents.
Review the publisher, license and authentication requirements before installing one.
The agent and its installer run as the computer's user. A separate home directory keeps
account files apart, but provides no OS sandbox. An agent can also use the system keychain.
Only install software you trust.

1. Under **Settings → AI**, select the work computer, then choose **Add account → ACP agents**.
2. Choose **ACP Registry** and enter an exact ID, or choose **Local ACP command** and
   enter a registered name. Web and mobile suggestions are a snapshot. A newly published ID works
   as soon as the registry lists a compatible distribution.
3. If the agent needs a key, enter only its environment variable name, such as
   `GEMINI_API_KEY`, under **API key variable name**. Supply the value in the separate
   sign-in prompt. Sign out to remove a key saved this way. For other methods, Opensteer
   offers sign-out when the agent advertises it. Otherwise use the agent's own sign-out
   command. A browser challenge may need to finish on the work computer.
4. Refresh the account to discover models. For an unlisted model, include its exact
   ID under **Additional model IDs** when adding the account. Separate multiple IDs
   with commas. The agent must support selecting those models.

The Runner prefers a native distribution and checks its SHA-256 digest when published.
It uses `tar` for archives and `unzip` for ZIPs on Linux. Other distributions require
`npm` or `uv` on the work computer. The Runner caches releases per platform and agent.
The daily update check runs in the background while the current copy remains available.
Before switching versions, the Runner checks that the new command responds to ACP
initialization. If the update fails, it keeps the previous copy. The Runner keeps
retired versions for at least a week and until a restart if it launched them.
The computer's owner maintains local commands.

### Register a local command

Create `~/.config/opensteer/acp/my-agent.json` in the Runner user's home directory on
the work computer. For example, if your installed program starts ACP with an `acp`
argument, use the following file and replace the executable with its absolute path.

```json
{
  "executable": "/opt/my-agent/bin/my-agent",
  "args": ["acp"],
  "env": {}
}
```

Enter `my-agent` as the registered name in Settings. Arguments are literal. Shell
expansion and pipelines are unavailable. Keep credentials out of this file.

### Compatibility

Opensteer negotiates ACP v1 or v2 and rechecks selected settings against the agent's
live options when a Run starts. It prefers one-time permission choices. If the agent
only offers lasting approval, **Always allow for this agent** can affect future actions.
Use full access only for tasks you trust. Opensteer's tools require HTTP MCP support.

ACP, Kiro and fx receive files as paths on the work computer. The agent must be
able to read those paths. Agents that advertise image input can also receive
images directly. Opensteer checks this again when the session starts.
Background agents of a Copilot that runs from the registry stop when their parent turn ends.

Some agents require terminal-only sign-in, client-hosted terminals or other extensions.
Those agents may require additional setup or be incompatible. A registry entry alone
does not guarantee that every agent feature works.

## Kiro and fx

Install [Kiro CLI](https://kiro.dev/docs/cli/) 2.27.0 or newer or [fx](https://fx.sh)
0.0.13 or newer on the work computer. Make sure the executable is on the Runner's
`PATH`. Run `kiro-cli login` or `fx login` there and refresh **Settings → AI**.
These engines use the computer's existing sign-in. Use the CLI to sign out.

Kiro uses its v3 engine. Supervised tasks turn autopilot off. For fx, supervised
tasks use Ask, and Auto lets fx review routine actions. Full access requires an fx
release that advertises it. Opensteer stops before sending a prompt if the requested
fx permission mode is unavailable. The Runner honors `FX_HOME` when set.

Refreshing Kiro checks the signed-in CLI's models and agent template without opening
a conversation. Kiro can take a moment to report the selected model's reasoning
effort choices. If the requested setting is unavailable, refresh the account and
choose a supported value.

Kiro queues a mid-turn message until the current tool finishes. Opensteer waits
for Kiro to confirm delivery. Newer fx versions can also take mid-turn messages
when they advertise support. Images wait for the next turn. Use the Kiro CLI
for its native compact and fork actions and hook controls.
