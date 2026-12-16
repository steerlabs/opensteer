# Opensteer

The operating system for AI agents.

Bring any agent onto your devices and work alongside them from anywhere.

Cloud sandboxes start blank, signed out of your accounts and stuck in a headless browser.
Opensteer gives every AI agent you use a real computer: your signed-in browser, desktop apps,
phone and files. Share the screen live, jump in anytime and steer your agents from your Mac, web
or phone.

## How it fits together

- **Home.** Where your browser profiles, apps, plugins, tasks and automations live. It runs on your
  own Mac, on a Linux server you run, or on an Opensteer Cloud Computer.
- **Device.** Your Mac, phone, Windows PC or Chrome browser, connected once and reachable from your
  Home.
- **Agent.** Every AI you use in one place. Run coding agents directly on your devices, or connect
  external AI apps over the Model Context Protocol (MCP).
- **You.** Start tasks, share the screen live, jump in anytime and steer everything from desktop,
  web or phone.

## What works with it

- **Connected agents.** Connect Claude, ChatGPT, Cursor, or any MCP client that supports OAuth
  sign-in to use your browser profiles, Mac apps, phones, plugins and tasks.
  A Home serves MCP over Streamable HTTP at `<home-origin>/mcp`; clients discover sign-in from
  there. See [Connecting an agent](docs/connecting-an-agent.md).
- **Coding agents.** Run Claude Code, Codex, Cursor, Grok, OpenCode, Pi, Antigravity, Muse Code,
  Kiro and fx. Add GitHub Copilot CLI or another agent through the ACP Registry, or register
  a local ACP command. See [AI engines](docs/ai-engines.md).
- **Real browser.** Signed-in browser profiles on your Home. Approve a site to copy its
  sign-in from Chrome into Opensteer.
- **Desktop apps and phones.** Drive approved Mac apps, an Android Agent Phone, or an iPhone screen
  through your Mac—including apps with no API.
- **Chats.** Connect Slack and iMessage to give Opensteer work right from your messages.
- **Automations.** Run scheduled routines or trigger tasks from webhooks.
- **Saved logins and cards.** On your Mac, Opensteer fills them into the page when you approve and
  does not return them to the agent. An agent working in that page can read what is on it. See
  [Passwords](docs/passwords.md).
- **Plugins.** Sandboxed tools for online services, with account links you review once and can
  remove. See [Plugin accounts](docs/plugin-accounts.md).

## Get started

**On your Mac** (macOS 13 or later, Apple silicon):

```sh
curl -fsSL https://github.com/steerlabs/opensteer/releases/latest/download/install.sh | sh
```

Or download it from [Releases](https://github.com/steerlabs/opensteer/releases). Open it and follow
setup to sign in, connect Chrome and pair your phone.

**On Windows.** There's no download yet, so run it from source for now.

**On a Linux server.** Run your own Home on one HTTPS hostname. See
[Opensteer Home on Linux](deploy/home/README.md).

**On a Cloud Computer.** If your Account offers a [Linux workspace](docs/linux-workspace.md),
connect it from Settings. You can run an agent on Linux without setting up SSH.

**From source.** Install the Node and pnpm versions in [package.json](package.json), Go and
Docker, then run

```sh
pnpm install --frozen-lockfile
pnpm setup:local
pnpm dev
```

## Security

You decide what each agent can touch. Connected agents start in Supervised mode unless you pick
Auto or Full access, and see only what you granted them (everything else looks as if it does not
exist). Tasks you start in Opensteer begin in Full access; pick a stricter mode when you want an
agent to ask before it acts. Disconnect ends an agent's access at once and stops what it started.
Opensteer can stop what happens next, but can't undo what an agent already did.

If you find a security problem, please tell us privately. See [SECURITY.md](SECURITY.md).

## Documents

- [What agents can use](docs/what-agents-can-use.md) explains Allow, Ask first and Don't allow.
- [Point and ask](docs/point.md) explains how to send a selection to a new or running task.
- [Known limits](docs/known-limits.md): what Opensteer does not guarantee, and what is not built
  on purpose.
- [Agent directory](docs/agent-directory.md): what "verified" means at consent.
- [Passwords](docs/passwords.md), [AI engines](docs/ai-engines.md) and
  [Plugin accounts](docs/plugin-accounts.md).
- [Opensteer Home on Linux](deploy/home/README.md).
- [Releases](docs/releases.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Acknowledgments

Opensteer builds on [T3 Code](https://github.com/pingdotgg/t3code) and other open source
projects. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)
