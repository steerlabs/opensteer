# Opensteer Cloud Computer Operations

Production runbook for Opensteer Cloud Computer.

- **Components:** Account (`apps/control-plane`, 2 GKE replicas + PostgreSQL), Home reconciler (`apps/home-provisioner`, 1 GKE replica, `Recreate`), Customer Home VMs (GCE Ubuntu 24.04, no browser), Browser pool hosts (GCE `c4-standard-16-lssd`, Firecracker micro-VMs).
- **CLI references (authoritative flags & JSON shapes):**
  - Account operator CLI: `node dist/cloud-computer-operator-main.js --help` (prints before loading Account config)
  - Home VM CLI: `sudo opensteer-home --help`
  - GCP VPC / IAM / pool setup: [deploy/home-provisioner/google-compute.md](../deploy/home-provisioner/google-compute.md)
  - Alerts & heartbeats: [deploy/monitoring/README.md](../deploy/monitoring/README.md)
  - Env var schemas & defaults: `apps/control-plane/src/config.ts`, `apps/home-provisioner/src/config.ts`

## First-time provider setup

### Secret placement (Kubernetes)

Put non-secret `OPENSTEER_CLOUD_COMPUTER_*` values in the `account-env` ConfigMap and Stripe/heartbeat secrets in the `opensteer-account-runtime` Secret Manager JSON (staged to mode `0600` files by the init container; setting both `<NAME>` and `<NAME>_FILE` fails startup). Mount `OPENSTEER_HOME_CLOUDFLARE_TOKEN` and `OPENSTEER_POOL_PROVISIONER_KEY` via `_FILE` on `home-provisioner`.

Set `OPENSTEER_CLOUD_COMPUTER_BACKUP_KEY_PROJECT` to a dedicated GCP project with Secret Manager enabled; grant the Account workload identity secret create/version/access/delete permissions there (`opensteer-backup-cc_*` secrets are destroyed on final deletion; never export them into DB backups).

### Stripe

1. Create one active recurring Price (`usage_type: licensed`, `interval_count: 1`) matching `OPENSTEER_CLOUD_COMPUTER_CURRENCY`, `_PRICE_MINOR`, and `_PRICE_INTERVAL` (Account pins API `2026-11-18.endive`; checkout returns 503 until offer validates).
2. Create a dedicated non-default Billing Portal configuration (`bpc_...`): enable payment-method updates and cancellation; disable subscription changes, customer updates, and invoice history.
3. Register webhook `https://<account-origin>/v1/cloud-computers/stripe-webhook` for these 7 events:
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`.

### Cloudflare

Create an API token with `Zone:DNS:Edit` restricted to the target zone(s). Keep customer subdomains and `*.<appHostSuffix>` free of pre-existing `CNAME`/`A`/`AAAA` records. Set `OPENSTEER_HOME_CLOUD_COMPUTER_DOMAIN` identically to Account so environments sharing a zone never sweep each other's records.

### Pre-deploy & subnet checks

- Keep **only** Home VMs and pool hosts in the Homes subnet (every Home's firewall opens TCP to the entire subnet on the pool agent/relay ports).
- After starting a new reconciler, confirm the lease reported `pool_network`:
  `select host(pool_network) || '/' || masklen(pool_network) from cloud_computer_provisioner_lease;`
  (Until reported, new VM `/boot` calls get 503 and can burn their 20-minute bootstrap token.)
- Pool agent/relay ports are fixed per running pool host (never equal to each other, 25, 465, 587, or admin port); changing them requires replacing every pool host (`pool-host-replace`) simultaneously.

## Releases and pools

### Publishing a Home release

1. Build & push the six `home` images (`deploy/container/docker-bake.hcl`) and collect immutable `@sha256:` digests.
2. Package installer: `bash deploy/home/package-installer.sh /path/to/opensteer-home-installer.sh && sha256sum /path/to/opensteer-home-installer.sh`; host at a clean HTTPS URL (no creds/query/fragment).
3. Publish the feed manifest at `OPENSTEER_CLOUD_COMPUTER_RELEASE_MANIFEST_URL` as `{"version","images","recipe":{"url","sha256"}}` **and** update `OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON` in Account (`version`, `installerUrl`, `installerSha256`, `images`). Either order is safe: Homes skip updates until manifest `recipe.sha256` and Account's `installerSha256` match, and flag prolonged mismatches in health reports.

### Rolling out a pool release

Update `OPENSTEER_CLOUD_COMPUTER_POOL_RELEASE_JSON` and restart Account, then replace hosts one at a time:
`node dist/cloud-computer-operator-main.js pool-host-replace <host-id>` — wait until `pool-host-show <host-id>` reports `phase: "ready"` on the new generation before the next host. Each replacement stops running browsers on that host for a few minutes so the durable profile disk moves; browsers cold-start with profiles intact (in-memory tabs are lost).

### Pool reuse & quarantine rules

Before filling or rotating pools (`cloud-computer-operator-main.js --help`):

- **S3 backup targets:** each target needs a unique `accessKeyId`, non-overlapping prefix, and permission to list/delete object versions & delete markers (avoid retention locks). Checkout fails with 503 if no free clean target exists.
- **Rotating a released egress endpoint (`needsRotation: true`):** change the proxy password at the provider **first**, then run `egress-rotate`.
- **Rotating a released backup target (`needsRotation: true`):** wait until Account finishes purging (`purgeComputerId` cleared), revoke the old S3 principal, create a new principal scoped to a fresh non-overlapping prefix, then run `backup-rotate`.
- **Removing an entry (`egress-remove` / `backup-remove`):** revoke credentials upstream before removing.

## When something goes wrong

Alerts in [deploy/monitoring](../deploy/monitoring/README.md) link directly to the `###` headings below.

### Setup that never becomes ready

- **Signal:** Page `account.cloud_computer.not_ready` (or digest `account.cloud_computer.setup_failed` / `account.cloud_computer.claim_failed` / `home-provisioner.pass.failed`).
- **Triage:**
  1. Run `show <id>` and inspect Account logs (`setup_failed`, `claim_failed`) and reconciler logs (`home-provisioner.pass.failed`).
  2. If the VM is reachable via SSH/console: `systemctl status opensteer-home-managed.service`, `journalctl -u opensteer-home-managed.service`, `sudo opensteer-home status`, `sudo opensteer-home logs <service>`.
  3. **Never-ready Home:** fix the broken release in Account first, then run `reissue-bootstrap <id>` (a failed first install after writing `config.env` never re-fetches `/boot` or runs the update timer on that VM; reissue bumps generation and powers off the bad VM with no user data lost).
  4. **Ready Home with claim error:** fix the root cause and run `claim-retry <id>`. For an unrecoverable previously-ready Home, use [Replacing a broken Home from a snapshot](#replacing-a-broken-home-from-a-snapshot).

### Expired bootstrap token

- **Signal:** `bootstrapExpiresAt` in `show <id>` is in the past; VM logs HTTP `401` / exit code `78` in `opensteer-home-managed.service`.
- **Action:**
  1. Run `node dist/cloud-computer-operator-main.js reissue-bootstrap <id>` (requires a free backup target if a VM was already dispatched).
  2. If an unverified replacement already exchanged credentials, stage the named snapshot into an unused backup target with a new restic password and pass a mode-`0600` JSON file `{"targetId":"<uuid>","password":"<pw>"}` to `reissue-bootstrap <id> <file>` (quarantines the old repository).

### Replacing a broken Home from a snapshot

No automatic path replaces a previously-ready (`everReady`) Home.

1. Find a snapshot ID (`8–64` lowercase hex) via `sudo opensteer-home snapshots` on the source VM (Account does not list snapshots; if the VM is gone, list via restic using the backup credentials).
2. Run `node dist/cloud-computer-operator-main.js replace <computer-id> <snapshot-id>`.
3. Monitor `show <computer-id>` until `phase: "ready"` and `claim.receiptAt` is non-null. The reconciler powers off the old VM and deletes it only after Account issues owner sign-in to the claimed replacement.

### Upgrading the reconciler

Always stop the old pod before starting the new one (`strategy.type: Recreate`). Clean `SIGTERM` releases the lease immediately (`home-provisioner.lease.released`); an unclean crash holds the lease up to 10 minutes before the new pod acquires it. An HTTP `400` lease refusal means a port collision (admin port matches agent/relay port) — fix config and restart.

### Untracked browser pool profile disk

- **Signal:** `home-provisioner.pool.untracked-profile-disk` / alert `digest-untracked-profile-disk`. Reconciler never auto-deletes durable profile disks.
- **Action (complete within 7 days of first alert):**
  1. Run `pool-host-list` and `pool-host-show <host-id>` to check if the disk belongs to a live or recovering host.
  2. Inspect in GCE: `gcloud compute disks describe <disk> --project="$PROJECT" --zone="$ZONE"` (check attachments, `opensteer-pool-host` label, creation time).
  3. If it belongs to a deleted host with zero slots remaining in Account and is unattached, delete it (`gcloud compute disks delete <disk> --project="$PROJECT" --zone="$ZONE"`) and log the deletion.

### Second reconciler started by mistake

- **Signal:** `home-provisioner.lease.conflict` (HTTP `409`) or startup failure on `OPENSTEER_HOME_PROVISIONER_REPLICAS != "1"`.
- **Action:** Scale Deployment back to `1` (`Recreate`), terminate any stray pod/local process, check `lease-show`, and wait for expiry (or run `lease-release <holder>` once expired).

### Provider rate limits

- **Signal:** `home-provisioner.provider.rate-limited` (HTTP `429` from Compute Engine or Cloudflare).
- **Action:** Lower `OPENSTEER_HOME_CONCURRENCY` (default `4`, min `1`) or raise `OPENSTEER_HOME_INTERVAL_MS` (default `10000`), and check for external scripts sharing the GCE quota or Cloudflare token.

### Account refusing the reconciler

- **Signal:** `home-provisioner.account.refused` (HTTP `401` / `403`; orphan sweep is skipped).
- **Action:** Verify the GKE `home-provisioner` ServiceAccount annotation matches `OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL`, `OPENSTEER_ACCOUNT_URL` matches `OPENSTEER_CONTROL_PLANE_PUBLIC_URL` (JWT audience), and `OPENSTEER_CLOUD_COMPUTER_*` is still enabled on Account.

### DNS or identity mismatch

- **Signal:** `show <id>` shows DNS failure, identity mismatch (`deploymentId` / `hostKeyFingerprint` changed), or `claim_failed` (`The Cloud Computer answered as a different Home`). Reconciler withdraws Home and wildcard DNS automatically on mismatch.
- **Action:**
  1. **Foreign DNS conflict:** inspect the hostname and `*.<appHostSuffix>` in Cloudflare and remove stale unmanaged records; next pass recreates managed records.
  2. **Identity mismatch:** do **not** manually point DNS back. Inspect `os-cc-<uuid>-<gen>` and `/etc/opensteer-home`, then rebuild with `reissue-bootstrap <id>` (never ready) or `replace <id> <snapshot-id>` (previously ready).

### App addresses, certificates, and domain cutover

App addresses (`https://<appkey>.<appHostSuffix>`) are off unless `OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN` is configured on a separate registrable domain in the **PSL private section** (non-PSL trial domains require `*_TRIAL=1` and share cross-computer site/CA quota — handful of computers only).

- **Pre-checks:** verify PSL private-suffix status, check CAA up to zone apex (must allow HTTP-01 / TLS-ALPN-01), and verify IPv6 reachability on ports 80/443 if `OPENSTEER_CLOUD_COMPUTER_IPV6=on`. On issuance failures, check `sudo opensteer-home logs gateway` for `on_demand_tls` ask failures, ACME challenge/CAA errors, or `rateLimited`.
- **Enable or move to a new apps domain (always provisioner first, Account second):**
  1. Grant `OPENSTEER_HOME_CLOUDFLARE_TOKEN` `Zone:DNS:Edit` on old + new zones.
  2. Set `OPENSTEER_HOME_APPS_DOMAIN` and `OPENSTEER_HOME_APPS_CLOUDFLARE_ZONE_ID`. Move the old domain and zone to `OPENSTEER_HOME_RETIRING_APPS_DOMAIN` and `OPENSTEER_HOME_RETIRING_APPS_CLOUDFLARE_ZONE_ID`. Unset zone IDs default to `OPENSTEER_HOME_CLOUDFLARE_ZONE_ID`. Restart the reconciler and wait for its lease.
  3. Update Account: set `OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN` to new domain and restart Account.
  4. **Mandatory zero-record check before clearing the single retiring slot:** paginate `GET /client/v4/zones/<retiring-zone-id>/dns_records?comment.startswith=Opensteer+Cloud+Computer&per_page=100` across all pages and confirm **0 records** remain under the retiring domain. Only then unset `OPENSTEER_HOME_RETIRING_APPS_*`, restart reconciler, and remove the old zone from the token. Never start a second cutover before clearing the retiring slot.
- **Disable app addresses (Account first, provisioner second):** unset `OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN` and restart Account; then unset `OPENSTEER_HOME_APPS_*`, move old domain/zone to `OPENSTEER_HOME_RETIRING_APPS_*`, restart reconciler, and wait for the zero-record check above before removing retiring config.
- **Roll back a cutover:** restore original domain in `OPENSTEER_HOME_APPS_*`, put abandoned new domain in `OPENSTEER_HOME_RETIRING_APPS_*`, restart reconciler first, restore Account's `OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN`, and keep retiring config until the zero-record check confirms 0 records.

### Stripe outage during delete

- **Signal:** `deletionRequestedAt` set in `show <id>` while billing is not `"canceled"`, or alerts `account.billing.deletion_unsettled` / `account.billing.cancelled_late` / `account.backup.erasure_pending`.
- **Action:**
  1. Check Stripe status, Account egress, and `OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY`.
  2. Once Stripe recovers, wait up to 60 s or run `delete <id>` immediately.
  3. **If `account.billing.cancelled_late` logged:** nothing is auto-refunded — check Stripe for any renewal charged between `deletionRequestedAt` and cancellation and refund it manually.
  4. Confirm `phase: "deleted"`, `tombstonedAt`, and backup object purge completion before rotating the backup target.

### Missed webhook

- **Signal:** Stripe payment/cancel not reflected after 60 s, or `account.billing.failed`.
- **Action:** Check Stripe Dashboard → Webhooks for `/v1/cloud-computers/stripe-webhook` (`401` = wrong webhook secret; `404` = Cloud Computer disabled). Inspect `account.billing.failed`, run `checkout-list` and `billing-reconcile`, fix secret/connectivity, and optionally resend failed Stripe events (deduplicated by event ID).

### No free backup target or egress endpoint

- **Signal:** `account.pool.low` (< 2 free), checkout 503 (`backup-list` shows none free), or `egressUnavailable: true` (`egress-list` shows none free).
- **Action:** Add entries (`backup-add` / `egress-add`) or rotate `needsRotation` entries per [Pool reuse & quarantine rules](#pool-reuse--quarantine-rules). For an active Home missing egress, run `egress-assign <computer-id>`.

### The account service is down

- **Signal:** Page `page-account-down` (`/healthz` failing across multiple regions for 2 min). Running Cloud Computers keep working for already-signed-in users; Stripe retries webhooks for 3 days.
- **Action:**
  1. `kubectl -n opensteer-system get pods -l app.kubernetes.io/name=account` and `kubectl -n opensteer-system logs deploy/account` (check `/healthz`, DB reachability, or startup migration refusal). If `0037_remove_organizations` refuses startup, follow the recovery hint in the migration error.
  2. Check load balancer and TLS certificate for the Account origin.
  3. After recovery, verify `account.billing.failed` stops within 60 s.

### The synthetic purchase failed

- **Signal:** Page `page-synthetic-failed-twice` (2 consecutive failures of `scripts/synthetic-cloud-computer.mjs` CronJob against staging/Stripe test mode).
- **Action:** Read the last two `synthetic.run.failed` logs (`step`, `detail`, `computerId`):
  - `payment`: Stripe Checkout UI changed, test offer mismatch, or webhook/billing pass failed ([Missed webhook](#missed-webhook)).
  - `ready` / `home`: triage with `computerId` under [Setup that never becomes ready](#setup-that-never-becomes-ready) or [DNS or identity mismatch](#dns-or-identity-mismatch) (production may share the bug).
  - `leftover` / `delete` / `gone`: follow [Stripe outage during delete](#stripe-outage-during-delete).

### A Cloud Computer reports a problem

- **Signal:** Digest `account.cloud_computer.unhealthy` (`codes`), `account.cloud_computer.report_missing` (> 1 h), or `account.cloud_computer.backup_overdue` (> 36 h).
- **Action:** Run `show <id>` (`health` field). On the VM: `sudo opensteer-home status` / `sudo opensteer-home logs <service>` (service or update issues), `journalctl -u opensteer-home-backup.service` (backup issues), or check GCE instance state if no report arrived.

### A Cloud Computer keeps going down

- **Signal:** Digest `account.cloud_computer.unstable` (run of outages lasting at least `OPENSTEER_CLOUD_COMPUTER_NOT_READY_MINUTES`, default 30, while the current outage is under 2 minutes or the Home has been ready again for less than the configured threshold).
- **Action:** Check `show <id>` (`phase`, `lastError`, `health`), reconciler logs (`home-provisioner.pass.failed`), and on the VM check `sudo opensteer-home status`, `journalctl -u opensteer-home-managed.service`, and `journalctl -u opensteer-home-update.service`.

### Restoring a backup by hand on the VM

1. Permanently stop the source VM first (prevent duplicate Host identities) and block in-flight claims on the target during cutover.
2. Ensure `/etc/opensteer-home/secrets/backup_{repository,password,accessKeyId,secretAccessKey}` exist (or export `RESTIC_*_FILE` / `AWS_*_FILE`).
3. Run `sudo opensteer-home restore --source-stopped [--replace] [SNAPSHOT_ID]` (omit ID for `latest`; `--replace` if overwriting an already-claimed Home).
4. Verify `sudo opensteer-home status` shows healthy services and `Claimed`.

### Failed update and its rollback

- **Signal:** `journalctl -u opensteer-home-update.service` shows rollback or `not-retried` / `waiting` / `older: refused`.
- **Action:**
  1. Inspect `journalctl -u opensteer-home-update.service` and `sudo opensteer-home logs <service>`.
  2. Confirm recovery with `sudo opensteer-home status`.
  3. Publish a fixed release (picked up on next hourly tick) or run `sudo opensteer-home update --retry` if the failure was machine-transient.
  4. To manually revert a committed bad release: `sudo opensteer-home rollback` (DB migrations are expand-only and stay applied; `update.failed` prevents the timer from reinstalling the reverted release). If the previous Host cannot run on the migrated DB, restore `/etc/opensteer-home/releases/<id>/database.dump` or a restic snapshot (`opensteer-home restore --source-stopped --replace`).
     Restoring the database dump loses every write made after it was taken.
