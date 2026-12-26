# Opensteer

The operating system for every AI agent.

Opensteer is a thin OS that runs on top of macOS, Linux, or Windows. It gives your AI agents access
to everything you use like your browsers, apps, files, and phone. Manage your agents, work alongside
them, and automate tasks from your computer or phone.

Works with your AI subscriptions and local models.

## Why Opensteer?

- **One workspace for all your agents.** Run every agent in one place, and choose what each one can
  access.
- **Collaborate with your agents.** Don't wait for a thread to reply. See what your agents are doing
  in real time and work on the same page with them, even from your phone.
- **Use your subscriptions.** Run agents on the Claude Code or Codex plan you already pay for instead
  of paying API prices.
- **Customizable interface.** Opensteer is built on thin APIs, and the UI is just a wrapper
  around them. Ask an agent to change the UI on desktop, web, or parts of the phone app.
- **Connect agents that run anywhere.** Agents on a remote server, including ChatGPT, can use the
  apps, devices, and context you share with them.
- **Open source and local.** Keep the context you need to automate work in one place, on your own
  computer. What agents remember about you is files you can read and change.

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

## Documents

- [What agents can use](docs/what-agents-can-use.md) explains Allow, Ask first and Don't allow.
- [Personal manager](docs/personal-manager.md) explains the conversation that works for you on its
  own, and how to change it.
- [Point and ask](docs/point.md) explains how to send a selection to a new or running task.
- [Known limits](docs/known-limits.md): what Opensteer does not guarantee, and what is not built
  on purpose.
- [Agent directory](docs/agent-directory.md): what "verified" means at consent.
- [Company sign-in](docs/company-sign-in.md): registering a company with the Account service.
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
