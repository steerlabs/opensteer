# Plugin accounts and OAuth

Provider registration and live checks: [setup skill](../.agents/skills/setup/SKILL.md) and [plugin-accounts reference](../.agents/skills/setup/references/plugin-accounts.md). Hosted Google credential groups: [deploy/account/oauth.md](../deploy/account/oauth.md).

## Callback URLs and registry rollout

- **Managed providers:** register `/v1/oauth-broker/callback/{provider}` on the Account origin (production: `https://accounts.opensteer.com`). The Portal is not a callback authority.
- **MCP / client metadata (with Account link):** Account serves fixed `/v1/oauth-broker/callback/mcp` and `/v1/oauth-broker/mcp/client-metadata.json`. Without an Account link, the Host serves direct `/v1/plugin-oauth/callback`.
- **Desktop loopback finish:** uses a sealed port in the reserved `48200–48215` range at `/oauth/integration-callback`, **only** when macOS confirms the initiating app owns the console and is the sole GUI login (otherwise falls back to the OS app link).
- **Updating the Account provider registry:**
  1. Dry-run: `pnpm exec tsx .github/scripts/account-oauth-registry.ts --project=<gcp-project> --version=<n> --dry-run`
  2. Re-run without `--dry-run` to create the new Secret Manager version.
  3. Update `ACCOUNT_RUNTIME_SECRET_VERSION` and `ACCOUNT_SECRET_PROVIDER_CLASS` in the GitHub `account` environment (or private `opensteer-infra` overlay).

## Authority and external provider quirks

- Agents may request accounts, never enter credentials or approve links; custom client secrets stay encrypted and write-only on the Host.
- Link-generation checks inside the committing engine transaction must never make HTTP/IPC calls or lock another DB pool.
- **Slack:** bot consent requires confidential Web OAuth.
- **Microsoft:** requires explicit delegated scopes and rejects `.default`.
- **GitHub:** App installation permissions and org approval remain separate from OAuth consent.
- **MCP servers:** must accept the exact redirect and preserve issuer, state, and PKCE checks (report incompatible servers rather than weakening checks).
- **Real-provider checks:** hermetic tests do not establish real-provider behavior; qualify against the live registration.
