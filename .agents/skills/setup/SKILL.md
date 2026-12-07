---
name: setup
description: External Slack/iMessage channel setup, external OAuth provider console registration rules (Slack, Microsoft, Discord, GitHub App), and GCP Secret Manager production OAuth registry rollouts.
---

# Setup

## Computers

- Remote computers require Remote access enabled (Settings → Account).
- Change what a connected computer offers on its Devices page rather than removing and re-adding
  it: removal signs it out and deletes its identity and SSH host key. Each device has one switch,
  "Let agents use this Mac/phone" (the stored policy's `use`, off for a new device unless its
  setup turned it on); under it, the Allowed list revokes one capability at a time, and agents ask
  (`computer_access_request`, answered Allow / Not now) for anything not yet allowed. The main
  computer has no switch: agents always use it.
- Approving a Mac app from another device does not grant macOS TCC permissions; those require local
  action on that Mac (see `mac-gui`).

## Messaging channels

- **Slack**: create an app at `https://api.slack.com/apps` from the manifest in
  `packages/channel-core/src/catalog.ts`, enable Socket Mode, install it, and enter the bot OAuth
  token and app-level token (`connections:write`) in Settings → Messaging (an integration OAuth
  sign-in does not configure messaging). Link "me" by sending the shown code from your Slack account,
  then add chats under Connected agents. Slack does not retain messages sent while paused.
- **iMessage**: configure on the Mac signed in to the bot's Apple account (Settings → Messaging →
  iMessage) with Messages connected at read and send; link "me" by texting the code from your phone.
  iMessage delivers messages sent while paused once resumed. The Mac's desktop helper reads and
  sends through Messages. Real Apple account behavior needs manual qualification. Web mock states:
  `?mock-agents=chats` and `chats-empty`.
- Owners enter provider secrets and bot tokens through the product, never in commits or logs.

## External OAuth provider registration

Provider endpoints and validation live in
`apps/control-plane/src/auth/hosted-oauth-provider-registry.ts` and `apps/control-plane/.env.example`.

- Production managed callback: `https://accounts.opensteer.com/v1/oauth-broker/callback/{provider}`
  (Google Account sign-in separately uses `https://accounts.opensteer.com/api/auth/callback/google`).
  Never invent a dev-port redirect; custom apps register the exact callback displayed during setup.
- External console constraints (must be qualified against the real provider; hermetic tests cannot
  prove provider acceptance):
  - **Slack**: confidential Web OAuth, not desktop PKCE bot consent.
  - **Microsoft**: confidential Web, organizational and personal accounts on `/common` v2, explicit
    delegated scopes (rejects `.default`).
  - **Discord**: confidential authorization code without PKCE.
  - **GitHub App**: enable expiring user tokens, disable OAuth during installation, register the
    exact installation URL (`https://github.com/apps/<app-slug>/installations/new`); user
    authorization and repository selection stay separate.
- Refresh refuses grants that exceed `allowedScopes` in `deploy/account/oauth-providers.json`.
  `placement.hosts` limits where managed tokens can be sent. Omitting `placement` disables one-click
  sign-in (`header` is lowercase, `scheme: null` means no scheme prefix).

## Production GCP OAuth registry rollout

Credentials live only in GCP Secret Manager (`opensteer-account-runtime`);
`deploy/account/oauth-providers.json` holds every field except credentials.

1. To add a new provider, first place its `clientId` and `clientSecret` into a registry entry of the
   runtime secret by hand.
2. With `gcloud` authenticated, dry-run then apply
   `pnpm exec tsx .github/scripts/account-oauth-registry.ts --project=<gcp-project> --version=<n> --dry-run`
   (also accepts `--manifest=<private-overlay>/account.yaml` or `ACCOUNT_GCP_PROJECT` /
   `ACCOUNT_RUNTIME_SECRET_VERSION`).
3. Update `ACCOUNT_RUNTIME_SECRET_VERSION` and bump `ACCOUNT_SECRET_PROVIDER_CLASS` to the next
   `account-runtime-v<N>` in the GitHub `account` environment (or private `opensteer-infra` overlay
   `account.yaml`) and deploy the Account image and manifest together. Roll back by restoring the
   previous image with its secret pin and class.
4. Verify `/v1/oauth-broker/metadata?version=5` lists every provider and any configured placement,
   then qualify consent, renewal, and revocation with an updated Host. Account deploys before
   Beta/Stable desktop releases (in-flight attempts and uncommitted refresh recovery across cutover
   must restart or reconnect).
