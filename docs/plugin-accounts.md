# Plugin accounts and OAuth

Agents can request an account link. The person enters credentials and approves the link; a custom client secret is write-only once saved.

Registering a provider and rolling out the Account registry: [setup skill](../.agents/skills/setup/SKILL.md). Hosted Google credential groups: [deploy/account/oauth.md](../deploy/account/oauth.md).

## Callback URLs

- **Managed providers:** `/v1/oauth-broker/callback/{provider}` on the Account origin (production: `https://accounts.opensteer.com`). The Portal is not a callback authority.
- **MCP servers, with an Account link:** Account serves `/v1/oauth-broker/callback/mcp` and `/v1/oauth-broker/mcp/client-metadata.json`. Without an Account link, the Host serves `/v1/plugin-oauth/callback`.
- **Desktop loopback finish:** a port in `48200–48215` at `/oauth/integration-callback`, used when macOS confirms the initiating app owns the console and is the only GUI login. Otherwise the OS app link finishes the sign-in.

## What providers require

- **GitHub:** App installation permissions and organization approval are separate from OAuth consent.
- **MCP servers:** Opensteer needs the server to accept the exact redirect and to pass issuer, state and PKCE checks. A server that cannot is reported as incompatible.
- **Real providers:** hermetic tests do not show how a real provider behaves; that takes a check against the live registration.
