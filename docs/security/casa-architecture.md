# Google Workspace data flow

This is the Opensteer portion of a CASA review for Google Workspace MCP connections.

1. The [Portal](../../apps/control-plane/src/auth/auth.ts) handles browser sign-in.
   The [Account broker](../../apps/control-plane/src/auth/hosted-oauth-broker-service.ts)
   exchanges provider codes and delivers the result to the requesting Home.
2. The [Home](../../apps/host/src/identity/credential-service.ts) stores encrypted
   grants for the connected account. Disconnecting removes the grant. Opensteer
   can also detect a provider revocation when it next refreshes the connection.
3. The [retention job](../../apps/host/src/plugins/plugin-executions.ts) clears
   completed Workspace results and reduces resolved requests to receipts after
   30 days by default. `OPENSTEER_WORKSPACE_PAYLOAD_TTL_DAYS` sets a shorter window.

The [review and restore guide](casa-key-custody-and-verification.md) covers key
storage and release evidence. Deployment and provider records cover infrastructure,
backups and downstream retention.
