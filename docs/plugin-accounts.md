# Plugin accounts

A plugin can use an account you connect. An agent can request the connection,
and you choose the account and approve access with the provider.

For provider setup, see the [provider registry](../deploy/account/oauth-providers.json)
and [Account deployment guide](../deploy/account/oauth.md). The registered callback
URL must match the one used by the connection. Managed providers use the Account
origin. For MCP servers, the callback depends on whether the Home is linked to Account.
