# Publishing an app

An app starts in its owner's Home on a Mac or personal cloud computer. The owner and
their agent can work there and test the page on connected devices. Local versions
stay private. The hosted copy has independent storage and keeps serving after
Home disconnects.

| Action               | Release                                                                   | Who can visit                                      |
| -------------------- | ------------------------------------------------------------------------- | -------------------------------------------------- |
| Test privately       | Check the built server with disposable data for up to 45 seconds          | No visitor access to the preview                   |
| Publish privately    | Deploy the chosen local version                                           | No new access                                      |
| First share          | Publish the chosen version if there is no copy, then issue a link         | Anyone with that link once the app is ready        |
| Make another link    | Keep the published version, even with a newer draft                       | Add a separately revocable link                    |
| Publish an update    | Replace the live version on success                                       | Keep existing links                                |
| Stop sharing         | Keep the release and saved data                                           | Revoke the selected links and close their sessions |
| Restart or roll back | Activate the current or previous output with current environment settings | Keep existing links                                |
| Remove cloud copy    | Delete cloud code, disk, archives and grants                              | All links stop working. Local source stays in Home |

The [agent guide](../../apps/runner/agent-skills/skills/plugins/references/writing-a-plugin.md#hosting-and-sharing)
uses the same Home commands as the UI. Review the files you publish. The packager
skips dependency caches, dotenv secrets, common credential files, local databases
and a server's `./data`. It cannot recognize secrets embedded in application code
or arbitrary documents. Give cloud apps only the runtime settings they need.
A hosted page has no Home SDK, local credentials or tunnel back to the Mac.

## What runs where

- The existing Account on GCP gives a linked Home a short-lived publishing
  token scoped to its account and deployment. Home checks the caller's grants
  and pins the requested source. It reserves an upload, puts one archive in R2
  and hands off a stable operation ID. Once accepted, work can finish while
  Home is offline. On reconnect, check that ID before starting another publish.
- The publisher and its bounded worker use PostgreSQL for attempts, leases,
  release pointers, environment settings and access. One active attempt is
  allowed per app. The gateway checks the link or its session before serving
  bytes. PostgreSQL notifications invalidate cached admissions on promotion
  and end active streams on revocation. Losing the listener closes connections.
- Static apps need a root `index.html`. The publisher verifies the archive
  digest and writes an immutable R2 prefix before changing the live pointer.
  There is no per-app compute for these pages.
- Server builds use a Dockerfile or Railpack and a private BuildKit service.
  The worker carries the Linux proxy, so only the destination app needs registry
  credentials. Reserve the filename `opensteer-app-proxy`. The app image needs
  `/bin/sh` and a portable start command. Listen on `PORT` and answer `GET /`
  with 2xx or 3xx promptly. Keep that handler cheap and free of side effects.
  A passing check only proves readiness. Test the actual behavior too.
- Each server has one private Fly Machine in steady state. A change in disk
  attachment can briefly require a second Machine. The edge targets the
  committed Machine and uses a fresh secret for each promotion. An in-place
  update can briefly interrupt requests. A failed or cancelled promotion
  restores the previous configuration when possible. If the worker loses
  control during that step, reconciliation closes the uncertain runtime.
  Inspect it and restore the retained release before resuming traffic.
- Static prefixes and server image references are retained for the current and
  previous distinct outputs. New builds use the pushed digest. Restart and
  rollback compare the expected current release ID and use the recorded output
  without uploading or rebuilding. Keep both registry digests available.
  Old tagged images need a separate inventory before registry cleanup.
  A missing artifact requires an explicit republish.

## Private checks and server commands

**Test privately** uploads a chosen server version and builds it once. The
publisher asks BuildKit to run the proxy, server and check against the pushed
digest in a disposable layer with only loopback networking. It never mounts
the live disk or injects production settings. Dependency installation during
the original build can still use the network. Use test fixtures for external
services. The built-in check requires a successful response from the app root
and a writable scratch data directory. An agent can supply a behavioral check
instead. No public URL or permanent preview server is created.

A passing preview can be promoted for 24 hours while the live release stays
the same. Publishing the checked version through Sharing reuses the digest.
Expired or mismatched promotion requests fail. Existing links keep serving
the previous release throughout a check. On promotion, the live server runs
with its real settings and must pass readiness again.

The owner can grant a connected agent **Read and write** on a particular
installed app in Connected agents. Home enforces the existing action and
approval rules. Full Access in the app's own lineage can run commands directly.
Other connections require the person's approval. A visitor link, a computer
grant alone, a plugin principal or read-only access cannot run commands.
Review the command before approving. Live maintenance and deploying new code
can both read application secrets and permanently change live data. Revoke
the grant to prevent further requests. An action already submitted can finish.

Only the publisher resolves the account, Home, app and inspected release to
the serving Machine. It rechecks Machine metadata and the rotated release
secret before running a [single command](https://docs.fly.io/flyctl/machine-exec).
No Fly credentials are sent to the agent. A command can wake its server.
Each app admits one command at a time. It cannot race a deploy or archive.
The publisher keeps an operation receipt with release, time and exit status,
without command output. An unknown result blocks conflicting work for two
minutes and the same key cannot execute again. Check the effect before a new
attempt. A timeout cannot undo writes or guarantee child processes stopped.

## Data, capacity and cost

Use `persistentData: true` for files and SQLite in `./data`. New disks start
empty. Each disk belongs to its app. Switching to static or turning off persistence
detaches it. Publishing with persistence enabled reconnects it. Neither archive
nor code rollback restores old data or old secrets. A candidate can write to
the mounted volume before it passes readiness. Use backward-compatible schema
changes, separate destructive migrations from startup, and test both versions
against a copy of the data.

The default Account limit is 20 registered apps, including drafts and archived
copies. For the beta rollout, set `OPENSTEER_HOSTED_APPS_MAX_PER_ACCOUNT=2`
and `OPENSTEER_HOSTED_APPS_BETA_ONLY=1` on Account. The linked Home reports
the installed desktop track when requesting a token. Stable and older Homes
receive a disabled response. The release track is a rollout signal, not proof
of a signed binary. Account still authenticates the Home and sets the quota.
The beta publisher builds one app at a time. Server Machines
use one shared CPU, one disk of 1 GB when requested, zero minimum running
Machines and [Fly autostop and autostart](https://fly.io/docs/reference/fly-proxy-autostop-autostart/).
Allow for cold starts. Incoming requests can wake a server and open connections
can keep it running. Reconnect streams after an update. The gateway bounds
the initial upstream response to 90 seconds. Background jobs cannot rely on
a sleeping Machine. One Machine and one regional disk have no automatic failover.

A server made private by revoking its last link normally archives after seven
days. A live shared app can wake on the next visit even after months of
inactivity. Previously archived copies need a one-time owner restore.
Archive frees compute and keeps the disk and retained outputs. Storage, backups, registry images, R2 operations,
network transfer and the shared services can still cost money. An app count
does not cap spend. Set provider budgets and alerts, monitor build queue age,
disk use, wake failures and monthly costs, and review unmatched Fly app reports.
An unmatched app may contain a recoverable disk. Reconcile ownership before
authorizing removal.

## Independent release

Account and PCC releases do not deploy hosting. Provision these dependencies
before enabling publishing for users.

1. Use a separate app domain. With workspace dependencies installed, run
   `bash .github/scripts/deploy-hosted-apps.sh --preflight`. It checks the
   BuildKit image digest pin and validates the configured domain against
   Account's private suffix list without cloud credentials. For a small
   trusted trial before registration, explicitly set `OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL=1` in both Account and
   the release shell. Sibling apps then share a browser site and may set
   cookies on their parent domain. Before broad rollout, verify registration
   in the [Public Suffix List](https://publicsuffix.org/list/), update the
   pinned suffix data and rerun without the trial flag. Verify the wildcard
   certificate, DNS to the edge and the dedicated publisher hostname separately.
2. Provision PostgreSQL and two private R2 buckets. Expire only the temporary
   `uploads/` prefix after a day. Both roles need the database URL, edge
   encryption key, R2 endpoint, static bucket and their own R2 credentials.
   Generate each encryption key independently from 32 random bytes, encoded
   as unpadded base64url. Back up the keys separately.
3. Put the [edge](edge.toml) on the tenant organization's `opensteer-edge`
   network. Give it static reads, a direct PostgreSQL session for LISTEN,
   reads of the app, access and deployment tables, and timestamp updates for
   visits. Keep the Fly token, environment key, archives and build service
   out of this role. Use private Flycast for the database and app upstreams.
   Fly Managed Postgres is on the organization's default network. For an
   edge on a custom network, put the [private TCP service](edge-postgres.toml)
   on the default network, allocate only a private Flycast IPv6 address into
   `opensteer-edge`, and deploy with `--no-public-ips --ha=false` and
   `--env PGHOST=<direct database hostname>`. The service forwards a single
   port and has no database credentials. Use its `.flycast` address in the
   edge's connection string with a separate reader. After migration, grant
   this reader only the extra timestamp writes it needs.

   ```sql
   GRANT UPDATE (last_visited_at) ON public.published_apps TO opensteer_edge;
   GRANT UPDATE (last_used_at) ON public.published_app_access TO opensteer_edge;
   ```

   Use the direct PostgreSQL endpoint for both services. Each service
   uses four pooled connections plus one direct listener.
   A rolling update of either service fits the Developer plan's 20 connections.

4. Run the [publisher](publisher.toml) in the infrastructure organization.
   It migrates the database and needs both buckets, the environment encryption
   key, the tenant Fly organization and its management token. Isolate the
   [rootless builder](buildkit.toml) on the dedicated `opensteer-buildkit-private`
   network. Allocate only a [private Flycast IPv6 address](https://docs.fly.io/networking/flycast)
   reachable by the publisher. Keep port 1234 inaccessible to the edge, tenant
   apps and the public internet. Always deploy the builder with
   `flyctl deploy --config deploy/hosted-apps/buildkit.toml --no-public-ips --ha=false`.
   Check `flyctl ips list --app opensteer-apps-buildkit` for existing public
   addresses before deploying. Set `FLY_BUILDKIT_TOKEN` with permission to
   list that app's IPs to enforce this check in the release script. Without
   that token the script checks only the image pin and domain locally.
   See [BuildKit mutual TLS](#buildkit-mutual-tls) for connection settings.
5. After the migration checks below, use a clean checkout of the reviewed
   commit with full history. Set `FLY_PUBLISHER_TOKEN` and `FLY_EDGE_TOKEN` for their respective
   release apps. Use `HOSTED_APPS_BOOTSTRAP=1` only for a verified first
   deployment with no stamped publisher. Serialize releases. The
   [release script](../../.github/scripts/deploy-hosted-apps.sh) builds the
   stamped worker and edge, deploys by digest and checks both addresses.

   ```sh
   RELEASE_VERSION=$(node scripts/release-version.cjs "$(git rev-parse HEAD)")
   bash .github/scripts/deploy-hosted-apps.sh "$(git rev-parse HEAD)" "$RELEASE_VERSION"
   ```

6. Configure the [Account](../account/account.env) publish URL, apps domain
   and Ed25519 token signing key together. The issuer must match the Account
   origin. The publisher fetches its public keys from
   `/.well-known/opensteer-hosted-apps-keys`. For an existing installation keep
   the matching pinned `HOSTED_APPS_TOKEN_PUBLIC_KEY_PEM` and legacy
   `HOSTED_APPS_INTERNAL_TOKEN` on the publisher until all old Account instances
   have drained. Validate signed account deletion against a disposable account
   before removing the legacy token. Keep the signing key in Account only.

## BuildKit mutual TLS

The [publisher](publisher.toml) uses private TCP when all BuildKit TLS settings
are absent. Keep the private network and `--no-public-ips` in place with mTLS
enabled. Drain builds before switching both ends together.

1. Issue separate server and client certificates. Include
   `opensteer-apps-buildkit.flycast` in the server certificate's DNS names.
   Keep the signing CA's private key off both apps.
2. On the builder, mount the client CA certificate, server certificate and
   server key as files readable by the rootless daemon. For
   [Fly secret-backed files](https://docs.fly.io/reference/configuration#the-files-section),
   store each PEM as a base64-encoded secret and map it to a `guest_path`
   with `[[files]]`. Set the builder's command to use the mounted paths.
   The client CA makes [BuildKit verify client certificates](https://github.com/moby/buildkit/blob/v0.35.1/cmd/buildkitd/main.go#L796-L808).

   ```toml
   [experimental]
   cmd = [
     "--addr", "tcp://0.0.0.0:1234",
     "--tlscacert", "/etc/buildkit/client-ca.pem",
     "--tlscert", "/etc/buildkit/server.pem",
     "--tlskey", "/etc/buildkit/server-key.pem",
   ]
   ```

3. On the publisher only, set `HOSTED_APPS_BUILDKIT_TLS_CA_CERT` (server CA),
   `HOSTED_APPS_BUILDKIT_TLS_CERT` (client certificate) and
   `HOSTED_APPS_BUILDKIT_TLS_KEY` (client key) together as raw multiline PEM
   secrets. Keep `HOSTED_APPS_BUILDKIT_HOST=tcp://opensteer-apps-buildkit.flycast:1234`.
   If the server certificate uses a different DNS name, set
   `HOSTED_APPS_BUILDKIT_TLS_SERVER_NAME` to that name. A partial configuration
   prevents startup. A failed TLS connection never retries in plaintext.
4. Verify a private build and preview before resuming publishing.

## Migrate and recover

**Existing standalone publisher.** Pause writes and drain old workers and
cleanup before migrations 0005 and 0006. Apply 0006 to the publisher before
enabling maintenance or previews. It adds execution receipts and preview fields.
Upgrade Home with additive migration 0207 to distinguish a successful private
check from a live publish. Keep old workers drained. Migration 0006 prevents
a preview from entering the server startup stages, but an old worker can
still claim the job and fail the check. Take a restorable database backup, inventory
app IDs, domains, active links, R2 prefixes, image references, volume IDs
and pending cleanup. Resolve duplicate active attempts before adding the
unique index. Verify the provider still has each referenced disk. Migration
keeps the live release ID, copies available image references, and adopts
an unambiguous disk pending retirement for the same app. Review remaining
successful deployments with a non-null `cleanup_fly_volume_id` manually.
A previously deleted disk requires a backup. Do not run an old cleanup worker
against the upgraded database. If the rollout fails, freeze mutations, keep
the compatible edge serving verified releases and fix forward. Restore the
database only in isolation and reconcile any newer grants, revocations, writes
and provider state before cutover.

**Apps still stored in Account.** Before Account migration 0045, pause legacy
writes and the new publisher. Restore each existing volume to its own
`os-app-v2-<appKey>` app on `net-<appKey>`. Keep the original. Supply publisher
settings plus `LEGACY_ACCOUNT_DATABASE_URL` and `LEGACY_HOSTED_APPS_SECRET_KEY`.
Give the [importer](../../apps/hosted-apps/src/migrate-legacy.ts) a JSON map
from legacy hosted app IDs to verified restored volume IDs.

```sh
pnpm --filter @opensteer/hosted-apps exec tsx src/migrate-legacy.ts /path/to/restored-volumes.json
```

Imported servers start archived. Verify owners, app keys, share grants,
environment names and data before explicitly publishing compatible code.
Preserve the original hosted domain. Local Home links need a new hosted link.

**Restore drill.** Quiesce writers, record the release and timestamps, and
take an application-consistent backup. Use SQLite's backup API for an open
database. Copy associated files consistently and keep a separate encrypted
backup. Restore a [volume snapshot](https://fly.io/docs/volumes/snapshots/)
or backup to a fresh disk in isolation. Check file hashes, `PRAGMA integrity_check`,
expected row counts and a representative read and write with the intended
release. Keep the original disk and compare newer writes. Only change the
production disk mapping with owner approval, the Machine stopped, a verified
app/region match and a recorded way back. Repeat the read checks before
reopening writes.

**Canary before expanding access.** With authorization, use a disposable owner
and actual providers. Publish static and server drafts, verify a link from a
second device with Home offline, revoke it during a stream, and confirm a cold
wake after a real idle stop. Run a private check, confirm the live digest
stayed unchanged, then promote it. Run a benign command through an authorized
agent and verify a revoked agent cannot repeat it. Write a row, restart,
update, fail a replacement, roll back, archive and switch modes. Verify the latest row at every step.
Restore the backup elsewhere and check it independently. Remove only these
test resources and check billing. Local tests exercise the state transitions
with PostgreSQL, simulated Fly and R2, and a real Go/Python/SQLite proxy test.
