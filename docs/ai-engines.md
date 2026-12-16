# AI engines

Engine sign-ins belong to the computer running the task. When you use an existing
Codex, Claude or Cursor sign-in, Opensteer uses that computer's installed CLI.
Available models and features depend on the engine and its version.

## When an agent asks you to sign in

Open the request in **Needs you**. It names the account and computer.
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

While a task is running, you can change the model, thinking level, or other
model options on the same account. The current reply keeps its settings. Each
message you queue uses the settings you chose when you sent it. To switch
accounts or start a fresh session, wait for the task to finish or stop it.

## GitHub Copilot

Choose **Settings → AI** and select the computer that will run the task.

- To use your Copilot subscription with Pi, add a **GitHub Copilot** account under **Pi**.
- To run GitHub's own CLI, open **ACP agents → Add account → ACP Registry**, enter
  `github-copilot-cli`, and choose **Install agent**. Leave the optional fields blank.
  Once installation finishes, choose **Sign in** and complete the device challenge on
  GitHub. The CLI needs an accessible credential store to persist a device login.

## ACP Registry and local commands

The [ACP Registry](https://agentclientprotocol.com/get-started/registry) lists third-party agents.
Review the publisher, license and authentication requirements before installing one.
The agent and its installer run as the computer's user. A separate home directory keeps
account files apart, but provides no OS sandbox. An agent can also use the system keychain.
Only install software you trust.

1. Under **Settings → AI**, select the work computer, then **ACP agents → Add account**.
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

ACP, Kiro and fx receive attachments as file paths on the work computer. The agent
must be able to read those paths. These integrations do not send native image blocks.
Copilot background agents stop when their parent turn ends.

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

Mid-turn steering for Kiro and fx, Kiro's native compact and fork actions, and Kiro
hook controls are unavailable through Opensteer. Use the vendor CLI for those actions.
