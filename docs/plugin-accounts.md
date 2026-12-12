# Plugin accounts

A plugin can use an account you connect. An agent can request the connection,
and you choose the account and approve access with the provider.

For a [new sandbox plugin](../apps/runner/agent-skills/skills/plugins/references/plugin-accounts.md),
the author declares where each provider can receive credentials. Review these
destinations when you link the account. The Home gives the plugin a sealed
handle and sends the secret to the declared service. A link can belong to you
or to the plugin. Some providers let you link several accounts and choose one
for a call. Trying a draft uses fake accounts and leaves your links alone.

For provider setup, see the [provider registry](../deploy/account/oauth-providers.json)
and [Account deployment guide](../deploy/account/oauth.md). The registered callback
URL must match the one used by the connection. Managed providers use the Account
origin. For MCP servers, the callback depends on whether the Home is linked to Account.
