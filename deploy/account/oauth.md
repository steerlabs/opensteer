# Hosted Google OAuth

[Account](account.yaml) loads the [provider registry](oauth-providers.json)
and [Google rollout groups](oauth-google-rollout.json). Set both `_CLIENT_ID`
and `_CLIENT_SECRET` for each enabled group in the runtime configuration.

| Credential prefix                       | Project                    | Use                            |
| --------------------------------------- | -------------------------- | ------------------------------ |
| `OPENSTEER_GOOGLE_CALENDAR_MCP`         | `opensteer-prod`           | Calendar MCP                   |
| `OPENSTEER_GOOGLE_APPS_MCP`             | `opensteer-apps-prod`      | Workspace MCP and Drive Picker |
| `OPENSTEER_GOOGLE_APPS_REST`            | `opensteer-apps-prod`      | REST and Photos Picker         |
| `OPENSTEER_GOOGLE_WORKSPACE_RESTRICTED` | `opensteer-workspace-prod` | Restricted Workspace MCP       |

Dedicated Drive and Gmail MCP clients take precedence over the shared MCP client.
Register each redirect at `/v1/oauth-broker/callback/<provider>` on the Account
origin. The [registry tool](../../.github/scripts/account-oauth-registry.ts)
supports `--dry-run`.

For a new runtime version, update `ACCOUNT_RUNTIME_SECRET_VERSION` and
`ACCOUNT_SECRET_PROVIDER_CLASS` together in the `account` environment. Verify
the provider list at `/v1/oauth-broker/metadata?version=5`.
