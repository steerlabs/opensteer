# Hosted Google OAuth

Set both `_CLIENT_ID` and `_CLIENT_SECRET` for each enabled credential group in the Account runtime JSON secret (omit both to keep a group disabled; a partial pair or duplicate rollout provider fails startup). Provider IDs, hosts, and scope ceilings live in [oauth-google-rollout.json](oauth-google-rollout.json) and [oauth-providers.json](oauth-providers.json).

| Credential prefix                       | Google Cloud project       | Registration                                                  |
| --------------------------------------- | -------------------------- | ------------------------------------------------------------- |
| `OPENSTEER_GOOGLE_CALENDAR_MCP`         | `opensteer-prod`           | Dedicated agentic Web client for `google-calendar-mcp`        |
| `OPENSTEER_GOOGLE_APPS_MCP`             | `opensteer-apps-prod`      | Agentic Web client for Track 2 Workspace MCP and Drive Picker |
| `OPENSTEER_GOOGLE_APPS_REST`            | `opensteer-apps-prod`      | Standard Web client for Track 2 REST and Photos Picker        |
| `OPENSTEER_GOOGLE_WORKSPACE_RESTRICTED` | `opensteer-workspace-prod` | Agentic Web client for Track 3 restricted Workspace MCP       |

## Console and rollout rules

- Keep all groups separate from legacy Google REST and Account sign-in credentials: Google can revoke grants across clients in the same Cloud project.
- `OPENSTEER_GOOGLE_DRIVE_MCP` or `OPENSTEER_GOOGLE_GMAIL_MCP`, if set, overrides the shared Track 2 MCP client for that provider to preserve existing grant client identities.
- Register one exact redirect per provider on its Web client: `https://accounts.opensteer.com/v1/oauth-broker/callback/<provider>` (or the staging broker origin for staging).
- After provisioning a new runtime secret version, update `ACCOUNT_RUNTIME_SECRET_VERSION` and `ACCOUNT_SECRET_PROVIDER_CLASS` together in the GitHub `account` environment and verify `/v1/oauth-broker/metadata?version=5`.
