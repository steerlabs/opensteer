# Hosted Google Workspace MCP OAuth

Create one Google OAuth web client per connector and select **Use this client for an AI-powered agent**. Enable the product API and its MCP API in that client's Google Cloud project. Google can revoke a user's grants across clients in the same project. Use a separate project for each Workspace MCP client and keep those projects separate from the legacy Google REST broker and Account sign-in projects. [Google Workspace MCP setup](https://developers.google.com/workspace/guides/configure-mcp-servers) · [Google token revocation](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke)

| Provider              | MCP host                     | Sole OAuth scope                                  | Runtime secret fields                                                                       |
| --------------------- | ---------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `google-calendar-mcp` | `calendarmcp.googleapis.com` | `https://www.googleapis.com/auth/calendar.events` | `OPENSTEER_GOOGLE_CALENDAR_MCP_CLIENT_ID` and `OPENSTEER_GOOGLE_CALENDAR_MCP_CLIENT_SECRET` |
| `google-drive-mcp`    | `drivemcp.googleapis.com`    | `https://www.googleapis.com/auth/drive.file`      | `OPENSTEER_GOOGLE_DRIVE_MCP_CLIENT_ID` and `OPENSTEER_GOOGLE_DRIVE_MCP_CLIENT_SECRET`       |
| `google-gmail-mcp`    | `gmailmcp.googleapis.com`    | `https://www.googleapis.com/auth/gmail.send`      | `OPENSTEER_GOOGLE_GMAIL_MCP_CLIENT_ID` and `OPENSTEER_GOOGLE_GMAIL_MCP_CLIENT_SECRET`       |

Register the exact HTTPS redirect URI for each OAuth client you plan to enable.

- Calendar uses `https://accounts.opensteer.com/v1/oauth-broker/callback/google-calendar-mcp`.
- Drive uses `https://accounts.opensteer.com/v1/oauth-broker/callback/google-drive-mcp`.
- Gmail uses `https://accounts.opensteer.com/v1/oauth-broker/callback/google-gmail-mcp`.

Add each enabled client's pair to a new version of the `projects/opensteer-staging/secrets/opensteer-account-runtime` JSON secret. Preserve every existing field, including the nested `OPENSTEER_HOSTED_OAUTH_PROVIDERS` JSON string. That registry and [oauth-providers.json](oauth-providers.json) hold the ordinary providers. The Account init container appends the dedicated entries from the mounted Workspace templates and writes the combined registry to `OPENSTEER_HOSTED_OAUTH_PROVIDERS_FILE`. Omit both fields for any phase that should stay disabled. A partial pair or a Workspace MCP entry in the nested registry fails startup.

Update `ACCOUNT_RUNTIME_SECRET_VERSION` and `ACCOUNT_SECRET_PROVIDER_CLASS` together in the GitHub `account` environment. The release workflow uses the class name in both the `SecretProviderClass` and the Deployment's `raw-secrets` volume. After rollout, check `/v1/oauth-broker/metadata?version=4`. The enabled provider should have its sole scope in `allowedScopes` and its exact host in `placement.hosts`. Legacy `google` should still appear when it was configured before rollout. Drive and Gmail activation also requires their respective scopes to be absent from other registrations using the same Google OAuth endpoints, so existing Hosts can select the dedicated client.
