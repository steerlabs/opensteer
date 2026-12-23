# Hosted Google OAuth

Account reads its provider registry from the runtime secret, not from
[oauth-providers.json](oauth-providers.json). After editing that file:

1. Run the [registry tool](../../.github/scripts/account-oauth-registry.ts), which adds a new secret
   version. `--dry-run` shows the change first.
2. Update `ACCOUNT_RUNTIME_SECRET_VERSION` and `ACCOUNT_SECRET_PROVIDER_CLASS` together in the
   `account` environment, then release.
3. Check the provider list at `/v1/oauth-broker/metadata?version=5`.

Register `/v1/oauth-broker/callback/<provider>` on the Account origin with each provider. Each
[rollout group](oauth-google-rollout.json) you enable needs its `_CLIENT_ID` and `_CLIENT_SECRET`.

| Credential prefix                       | Google Cloud project       |
| --------------------------------------- | -------------------------- |
| `OPENSTEER_GOOGLE_CALENDAR_MCP`         | `opensteer-prod`           |
| `OPENSTEER_GOOGLE_APPS_MCP`             | `opensteer-apps-prod`      |
| `OPENSTEER_GOOGLE_APPS_REST`            | `opensteer-apps-prod`      |
| `OPENSTEER_GOOGLE_WORKSPACE_RESTRICTED` | `opensteer-workspace-prod` |
