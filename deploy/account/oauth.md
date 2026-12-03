# Hosted Google OAuth

Set both `_CLIENT_ID` and `_CLIENT_SECRET` for each enabled credential group in the Account runtime JSON secret. The init container expands each group into separate provider registrations with exact scopes and credential hosts. See [the rollout template](oauth-google-rollout.json) for the provider IDs, hosts, and scope ceilings.

| Credential prefix                       | Google Cloud project       | Registration                                                  |
| --------------------------------------- | -------------------------- | ------------------------------------------------------------- |
| `OPENSTEER_GOOGLE_CALENDAR_MCP`         | `opensteer-prod`           | Dedicated agentic Web client for `google-calendar-mcp`        |
| `OPENSTEER_GOOGLE_APPS_MCP`             | `opensteer-apps-prod`      | Agentic Web client for Track 2 Workspace MCP and Drive Picker |
| `OPENSTEER_GOOGLE_APPS_REST`            | `opensteer-apps-prod`      | Standard Web client for Track 2 REST and Photos Picker        |
| `OPENSTEER_GOOGLE_WORKSPACE_RESTRICTED` | `opensteer-workspace-prod` | Agentic Web client for Track 3 restricted Workspace MCP       |

A configured `OPENSTEER_GOOGLE_DRIVE_MCP` or `OPENSTEER_GOOGLE_GMAIL_MCP` pair takes precedence over the shared Track 2 MCP client for that provider. This preserves the client identity of existing grants. Keep all groups separate from legacy Google REST and Account sign-in credentials. Google can revoke a user's grants across clients in the same project. [Workspace MCP setup](https://developers.google.com/workspace/guides/configure-mcp-servers) · [Google token revocation](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke)

Register one exact redirect per provider on its Web client. For production, use `https://accounts.opensteer.com/v1/oauth-broker/callback/<provider>` with the literal provider ID. Staging credentials use the staging broker origin.

Preserve the existing fields in the runtime secret, including the nested `OPENSTEER_HOSTED_OAUTH_PROVIDERS` JSON for [ordinary providers](oauth-providers.json). Omit both fields for a group that should stay disabled. A partial pair or a rollout provider in the nested registry fails startup.

When provisioning a new runtime secret version, update `ACCOUNT_RUNTIME_SECRET_VERSION` and `ACCOUNT_SECRET_PROVIDER_CLASS` together in the GitHub `account` environment. Check `/v1/oauth-broker/metadata?version=5` for the enabled profiles. The v4 metadata keeps the legacy provider view. Set `managedProvider` in the connector's `oauth2()` declaration to bind it to a profile.

Drive Picker opts in with `authorizationParams: { trigger_onepick: "true" }` and optionally `allow_multiple: "true"`. The broker returns picked IDs in the encrypted authorization result. Declare `picked_file_ids: plain(array(string())).optional()` alongside `access_token` in the OAuth response projection to read the selection from the connected account in server-side connector code. The Host saves projected values in the encrypted grant before acknowledging the result. [Google Drive Picker OAuth parameters](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker)
