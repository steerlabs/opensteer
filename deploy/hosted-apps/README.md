# Hosted app publishing

The Home packages an app. Account authorizes publishing with a short-lived Ed25519 token.
The publisher reserves the upload and the Home sends the archive directly to R2. Static
publishes commit once their files are present. Server publishes run from a PostgreSQL queue.
An app keeps its address when its next version changes between static and server.

The edge validates links and cookies, serves static files from the private assets bucket,
and sends server requests to the app's private Flycast address. The publisher reads machine
health through the Fly Machines API. It has no connection to any tenant app network.

## Deploy

For a cutover with existing hosted apps, finish the import below before starting the publisher.
The import creates the database schema and registers restored volumes before reconciliation begins.

- Build the `hosted-apps` and `hosted-apps-worker` targets of
  `deploy/container/Containerfile`. Deploy those images with `edge.toml` and
  `publisher.toml` respectively. Build the proxy image from `apps/hosted-apps/proxy`
  and pass a digest-pinned public image reference as `HOSTED_APPS_PROXY_IMAGE`.
- Create the edge in the tenant organization on its `opensteer-edge` network. Create the
  publisher and PostgreSQL in the infrastructure organization. Give the PostgreSQL app a TCP
  service on port 5432, with a private Flycast address allocated into the tenant organization's
  `opensteer-edge` network (`fly ips allocate-v6 --private --app "$POSTGRES_APP" --org "$TENANT_ORG" --network opensteer-edge`). Use the private PostgreSQL address in each role's network,
  with verified TLS and a dedicated database role for the edge.
  The edge needs SELECT on `published_apps`, `published_app_access`, and
  `published_app_deploys`, plus UPDATE on `published_apps.last_visited_at` and
  `published_app_access.last_used_at`. Use a direct session connection for LISTEN.
- Deploy `buildkit.toml` with one machine on an isolated infrastructure network. Give BuildKit
  only a private Flycast endpoint scoped to the publisher's network and configure `HOSTED_APPS_BUILDKIT_HOST` with its private address. Fly Proxy starts and stops the machine based on active TCP connections.
- Set `HOSTED_APPS_DATABASE_URL`, `HOSTED_APPS_EDGE_SECRET_KEY`, `HOSTED_APPS_R2_ENDPOINT`,
  `HOSTED_APPS_R2_STATIC_BUCKET`, `HOSTED_APPS_R2_ACCESS_KEY_ID`, and
  `HOSTED_APPS_R2_SECRET_ACCESS_KEY` on both roles. Give the edge a read-only R2 token scoped
  to the static bucket. The publisher can write both buckets.
- On the publisher also set `HOSTED_APPS_R2_ARCHIVE_BUCKET`, `HOSTED_APPS_ENV_SECRET_KEY`,
  `HOSTED_APPS_TOKEN_PUBLIC_KEY_PEM`, `HOSTED_APPS_ACCOUNT_ISSUER`,
  `HOSTED_APPS_INTERNAL_TOKEN`, `HOSTED_APPS_FLY_API_TOKEN`, and `HOSTED_APPS_FLY_ORG`.
  The two AES keys are independent base64url-encoded 32-byte keys. Set an archive-bucket
  lifecycle rule to expire only the `uploads/` prefix after one day.
- Point `publish.opensteerapp.com` at the publisher and the wildcard at edge. Configure
  TLS on both. Before opening publishing, add `opensteerapp.com` to the
  [Public Suffix List](https://github.com/publicsuffix/list/blob/main/docs/guidelines.md)
  and verify that the entry has reached Opensteer's supported browsers and domain validator.
  Submission requires more than two years left on the domain registration, a `_psl` TXT
  record pointing to the submission, and abuse and security contacts that meet the
  [submission checklist](https://github.com/publicsuffix/list/blob/main/.github/pull_request_template.md).
  Scope the publisher token to the tenant organization and keep the Account signing key on Account.
  The Account config lives in `deploy/account/account.env`.

With the default retention settings, a private server copy keeps its machine for seven days.
An unused shared server copy archives after 30 days. Both paths retain any mounted application data.
The person can republish the archived copy in Opensteer. Visitors can wake a normally stopped
machine through Fly Proxy. Archival requires the owner to publish again.
If a publisher loses its lease while changing a live machine, the link sleeps until the owner
republishes. The reconciler removes the unconfirmed machine and keeps the data from the last
successful release.

## Existing hosted apps

Before Account migration 0045, freeze legacy hosted-app changes and migrate from a trusted
operator environment with the new publisher stopped. Restore every legacy data volume into its own isolated `os-app-v2-<appKey>`
Fly app on `net-<appKey>` in the tenant organization. Keep the old app and volume until the
destination has been checked. Pass a JSON object mapping each legacy hosted-app ID to its restored
volume ID to the importer. The importer refuses a legacy volume without a verified restore.

Run the importer with the publisher's database, cipher, and Fly settings plus
`LEGACY_ACCOUNT_DATABASE_URL` and `LEGACY_HOSTED_APPS_SECRET_KEY`:

```sh
pnpm --filter @opensteer/hosted-apps exec tsx src/migrate-legacy.ts /path/to/restored-volumes.json
```

It preserves owner, app address, share links, environment settings, and volumes. Imported servers
open as archived until their owners republish. Account migration 0045 checks that the importer
copied all records before removing the old tables. Existing local Home links require a new cloud
link because the Home becomes private. Retire the old Fly resources after checking the new copy.

## Verify before cutover

Exercise a static deploy and an actual Railpack or Dockerfile build on a disposable publishing
installation. Confirm that tenant apps have only the assigned Flycast address, that an idle build
machine stops, that two independent edge replicas revoke a warmed link, and that a persistent
server can archive and republish without losing data. Cancel a replacement before it commits
and verify that the previous release still serves the same link.
