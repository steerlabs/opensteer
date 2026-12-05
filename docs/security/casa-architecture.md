# CASA architecture

Control map for external CASA assessment of Account, Portal, and Home handling of Google Workspace MCP plugins.

## OAuth and credential custody

1. **Browser → Account:** OAuth authorization requires `state` and `S256` PKCE; Portal verifies browser-bound state + issuer and exchanges codes server-side ([auth.ts](../../apps/control-plane/src/auth/auth.ts)).
2. **Account broker → Home:** Broker exchanges provider codes and seals authorization/refresh results to the Home's ephemeral public key (X25519 + HKDF-SHA-256 + AES-256-GCM with binding context); pending broker context uses a separate versioned AES-GCM key; ACK and expiry sweep clear ciphertext ([hosted-oauth-broker-service.ts](../../apps/control-plane/src/auth/hosted-oauth-broker-service.ts), [broker-sealing.ts](../../packages/control-plane-protocol/src/broker-sealing.ts)).
3. **Home → Google Workspace MCP:** Home PostgreSQL stores OAuth grants and credential projections encrypted with AES-256-GCM bound to account ID ([credentials.ts](../../packages/plugin-engine/sdk/src/implementation/credentials.ts), [credential-service.ts](../../apps/host/src/identity/credential-service.ts)).

## Revocation and retention

- **Disconnect / `invalid_grant`:** Disconnect scrubs linked plugin payloads and deletes the OAuth grant; terminal refresh failure erases refresh tokens and credential projections and scrubs related execution results and Requests ([oauth.ts](../../packages/plugin-engine/sdk/src/implementation/oauth.ts), [plugin-agent-store.ts](../../packages/database/src/plugin-agent-store.ts)). Upstream revocation is detected at renewal (may go undetected while idle).
- **Workspace payload expiry:** Startup + hourly sweep clears completed Workspace execution results and rewrites resolved Requests to minimal receipts after 30 days by default (`OPENSTEER_WORKSPACE_PAYLOAD_TTL_DAYS` supports `1..30`, [plugin-executions.ts](../../apps/host/src/plugins/plugin-executions.ts)).

## Deployment & external controls

- **Browser headers:** Account and Portal enforce HSTS, frame-denying CSP + `X-Frame-Options`, `nosniff`, `no-referrer`, and `Permissions-Policy` on all responses; request-line logging is suppressed ([browser-http.ts](../../apps/control-plane/src/portal/browser-http.ts)).
- **Model Armor (external GCP control):** Enable project-level Google MCP inspection with `INSPECT_AND_BLOCK` and payload logging disabled; collect floor settings + synthetic block evidence per project ([google-drive-review/README.md](../../experiments/google-drive-review/README.md), [Google MCP security](https://developers.google.com/workspace/guides/configure-mcp-security)).
- **Account NetworkPolicy:** Allows inbound TCP 4142; outbound limited to DNS, external IPv4 HTTPS, GKE metadata, and TCP 3307 to `ACCOUNT_CLOUD_SQL_PRIVATE_IP` via in-pod Cloud SQL Auth Proxy ([network-policy.yaml](../../deploy/account/network-policy.yaml)).

Evidence for edge TLS/logs, external key custody, backups/restores, plugin-owned storage, transcripts, and downstream model retention comes from the assessed deployment and providers.
