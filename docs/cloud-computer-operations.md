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
- Create the Homes' snapshot schedule and set `OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE` before starting a reconciler ([google-compute.md, step 4](../deploy/home-provisioner/google-compute.md#4-snapshot-schedule-for-home-disks)); it refuses to start without the schedule.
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
  4. **Ready Home with claim error:** fix the root cause and run `claim-retry <id>`. For an unrecoverable previously-ready Home, use [Restoring a Home's disk from a snapshot](#restoring-a-homes-disk-from-a-snapshot).

### Expired bootstrap token

- **Signal:** `bootstrapExpiresAt` in `show <id>` is in the past; VM logs HTTP `401` / exit code `78` in `opensteer-home-managed.service`.
- **Action:** Run `node dist/cloud-computer-operator-main.js reissue-bootstrap <id>` (requires a free backup target if a VM was already dispatched).

### Restoring a Home's disk from a snapshot

**Rehearse this procedure end to end on a test Home before relying on it for a customer's Home.** It follows Compute Engine's documentation; the provisioner's own tests do not run it.

A Cloud Computer's data is its VM's boot disk. Compute Engine snapshots that disk on the schedule named by `OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE` ([google-compute.md, step 4](../deploy/home-provisioner/google-compute.md#4-snapshot-schedule-for-home-disks)). This procedure puts a snapshot back as the boot disk of the **same** instance: the instance name, its reserved address, the generation, and the Home's credentials on the disk stay as they are, so Account needs no change. Everything written on the Home after the snapshot was taken is lost.

Before you start:

- **The snapshot must be newer than the Home's last move and credential rotation.** The restored disk carries the Home's credentials as they were when the snapshot was taken, and Account accepts only the current ones: a move onto or off this Home, or a "Start new" that replaced it, changes them. A snapshot from before that fails step 6: the Home does not reach `ready` with the recorded `deploymentId` and `hostKeyFingerprint`, or `sudo opensteer-home status` does not show `Claimed`. There is no in-place recovery from that. Restore a newer snapshot if one exists; if none does, the owner starts new ("Start new" on another of their devices) and the restored disk's Opensteer is not used again.
- **Finish within the hour, or tell the owner first.** The main computer's lease lasts about an hour. While the Home is suspended longer than that, its owner's other devices offer "Start new"; taking it makes the restored Home's Opensteer unusable. Do steps 2 to 5 within the hour, or tell the owner before step 2 not to take "Start new" until the Home is back.
- **Withdraw a bad update before restoring past it.** A Home restored to a snapshot from before a bad update installs that update again at its next hourly check. Before step 5, publish a fixed release, or set the feed and Account back to the release the snapshot runs ([Publishing a Home release](#publishing-a-home-release)).
- **Point-in-time state returns on restore.** A disk snapshot restores Postgres as of when the snapshot was taken: any connected agent disconnected, person session signed out, or queued task completed after the snapshot will still be present in the restored database. Tell the owner to review **Settings → Connected agents**, **Devices / Sessions**, and queued tasks as soon as the Home comes back — and if the restore follows a security incident where an agent or session was revoked after the snapshot, revoke those rows in the restored database before unsuspending in step 5.

Set `PROJECT`, `ZONE`, `DISK_TYPE` and `DISK_SIZE_GB` (the provisioner's `OPENSTEER_HOME_GCP_DISK_TYPE` and `_DISK_SIZE_GB`), `ID` (the computer ID, `cc_<uuid>`), and from `show <id>` the generation `GEN`, then `VM="os-${ID/_/-}-${GEN}"`.

1. **List the computer's snapshots**, newest first (every generation's, and those of a disk restored earlier):

   ```sh
   gcloud compute snapshots list --project="$PROJECT" --sort-by=~creationTimestamp \
     --format='csv[no-heading](name,creationTimestamp,status,sourceDisk)' \
     | grep -E "/disks/os-${ID/_/-}-[0-9]+(-[a-z0-9]+)?\$"
   ```

   Pick a `READY` snapshot taken before the problem began and after the Home's last move or credential rotation, and set `SNAPSHOT` to its name.

2. **Stop the Home:** `node dist/cloud-computer-operator-main.js suspend <id> "Restoring the Home's disk"` (the owner sees this reason while it is suspended). Wait until `show <id>` reports `phase: "suspended"`: the reconciler has withdrawn its DNS and stopped the VM (`gcloud compute instances describe "$VM" --project="$PROJECT" --zone="$ZONE" --format='value(status)'` is `TERMINATED`). A computer waiting to adopt has its open transfers cancelled by the suspension.
3. **Create a disk from the snapshot**, named after the instance with one more part (the reconciler traces snapshots to their computer by this name), of the configured type and at least the snapshot's source size:

   ```sh
   DISK="${VM}-r$(date -u +%Y%m%d%H%M)"
   gcloud compute disks create "$DISK" --project="$PROJECT" --zone="$ZONE" \
     --source-snapshot="$SNAPSHOT" --type="$DISK_TYPE" --size="${DISK_SIZE_GB}GB"
   gcloud compute disks describe "$DISK" --project="$PROJECT" --zone="$ZONE" \
     --format='value(guestOsFeatures[].type)'
   ```

   Home VMs use Secure Boot, and the new boot disk must be UEFI-compatible like the one it replaces. If `UEFI_COMPATIBLE` is not listed, delete the disk and create it again with `--guest-os-features=UEFI_COMPATIBLE`.

4. **Swap the boot disk.** Note the current boot disk first (`gcloud compute instances describe "$VM" --project="$PROJECT" --zone="$ZONE" --format='value(disks[0].source.basename())'`, usually `$VM`) as `OLD_DISK`.

   ```sh
   gcloud compute instances detach-disk "$VM" --project="$PROJECT" --zone="$ZONE" --disk="$OLD_DISK"
   gcloud compute instances attach-disk "$VM" --project="$PROJECT" --zone="$ZONE" --disk="$DISK" --boot
   gcloud compute instances set-disk-auto-delete "$VM" --project="$PROJECT" --zone="$ZONE" \
     --disk="$DISK" --auto-delete
   ```

   Auto-delete matters: deleting the computer deletes its instance, and only an auto-delete disk goes with it.

5. **Start the Home:** `node dist/cloud-computer-operator-main.js unsuspend <id>`. The reconciler starts the VM, publishes DNS, and attaches the snapshot schedule to the new disk once the Home is ready.
6. **Verify:** `show <id>` reaches `phase: "ready"` with the same `deploymentId` and `hostKeyFingerprint` as before; on the VM, `sudo opensteer-home status` shows healthy services and `Claimed`. `gcloud compute disks describe "$DISK" --project="$PROJECT" --zone="$ZONE" --format='value(resourcePolicies)'` names the snapshot schedule. If Shielded VM integrity monitoring reports a failure for the new disk, relearn its baseline with `gcloud compute instances update "$VM" --project="$PROJECT" --zone="$ZONE" --shielded-learn-integrity-policy` while the VM runs.
7. **Clean up** once the owner confirms their Opensteer: delete `OLD_DISK` (`gcloud compute disks delete "$OLD_DISK" --project="$PROJECT" --zone="$ZONE"`). Its snapshots stay until the computer is deleted, when the reconciler deletes them with the rest. If the computer is deleted first, the reconciler deletes `OLD_DISK` too: when a computer is deleted it deletes every disk named after its instances that no instance uses, before its snapshots.

**If the instance itself is gone** (deleted outside the reconciler; `show <id>` names a `providerServerRef` that `gcloud compute instances describe "$VM"` does not find): suspend as in step 2, create the disk as in step 3, then create the instance again by hand with exactly what the provisioner gives a Home (`apps/home-provisioner/src/google-compute.ts`, `create`), its reserved address `${VM}-ip`, and the restored disk as its boot disk. The machine type is `OPENSTEER_HOME_GCP_MACHINE_TYPE` unless `show <id>` names a server type.

```sh
ADDRESS=$(gcloud compute addresses describe "${VM}-ip" --project="$PROJECT" \
  --region="${ZONE%-*}" --format='value(address)')
gcloud compute instances create "$VM" --project="$PROJECT" --zone="$ZONE" \
  --machine-type="$MACHINE_TYPE" --subnet="$SUBNET" --address="$ADDRESS" --network-tier=PREMIUM \
  --disk="name=$DISK,boot=yes,auto-delete=yes" \
  --labels="opensteer-cloud-computer=$ID,opensteer-managed-by=home-provisioner,opensteer-generation=$GEN" \
  --tags=opensteer-cloud-computers --no-service-account --no-scopes \
  --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
  --maintenance-policy=MIGRATE \
  --metadata=enable-oslogin=TRUE,block-project-ssh-keys=TRUE,disable-legacy-endpoints=TRUE,serial-port-enable=FALSE
```

On a dual-stack subnet add `--stack-type=IPV4_IPV6 --ipv6-network-tier=PREMIUM`. The instance gets a new numeric ID; the reconciler finds it by name and labels and reports it to Account. Then continue from step 5. If the reserved address is gone too, reserve `${VM}-ip` again first (`gcloud compute addresses create "${VM}-ip" --project="$PROJECT" --region="${ZONE%-*}" --network-tier=PREMIUM`, then `gcloud compute addresses update "${VM}-ip" --project="$PROJECT" --region="${ZONE%-*}" --update-labels="opensteer-cloud-computer=$ID,opensteer-managed-by=home-provisioner,opensteer-generation=$GEN"`); DNS follows the new address.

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
  2. **Identity mismatch:** do **not** manually point DNS back. Inspect `os-cc-<uuid>-<gen>` and `/etc/opensteer-home`, then rebuild with `reissue-bootstrap <id>` (never ready) or [restore its disk from a snapshot](#restoring-a-homes-disk-from-a-snapshot) taken before the mismatch (previously ready).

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

- **Signal:** Digest `account.cloud_computer.unhealthy` (`codes`) or `account.cloud_computer.report_missing` (> 1 h).
- **Action:** Run `show <id>` (`health` field). On the VM: `sudo opensteer-home status` / `sudo opensteer-home logs <service>` (service or update issues), or check GCE instance state if no report arrived.

### A Cloud Computer keeps going down

- **Signal:** Digest `account.cloud_computer.unstable` (run of outages lasting at least `OPENSTEER_CLOUD_COMPUTER_NOT_READY_MINUTES`, default 30, while the current outage is under 2 minutes or the Home has been ready again for less than the configured threshold).
- **Action:** Check `show <id>` (`phase`, `lastError`, `health`), reconciler logs (`home-provisioner.pass.failed`), and on the VM check `sudo opensteer-home status`, `journalctl -u opensteer-home-managed.service`, and `journalctl -u opensteer-home-update.service`.

### Failed update and its rollback

- **Signal:** `journalctl -u opensteer-home-update.service` shows rollback or `not-retried` / `waiting` / `older: refused`.
- **Action:**
  1. Inspect `journalctl -u opensteer-home-update.service` and `sudo opensteer-home logs <service>`.
  2. Confirm recovery with `sudo opensteer-home status`.
  3. Publish a fixed release (picked up on next hourly tick) or run `sudo opensteer-home update --retry` if the failure was machine-transient.
  4. To manually revert a committed bad release: `sudo opensteer-home rollback` (DB migrations are expand-only and stay applied; `update.failed` prevents the timer from reinstalling the reverted release). If the previous Host cannot run on the migrated DB, restore `/etc/opensteer-home/releases/<id>/database.dump` or [restore the disk from a snapshot](#restoring-a-homes-disk-from-a-snapshot) taken before the update.
     Either loses every write made after the dump or snapshot was taken.
