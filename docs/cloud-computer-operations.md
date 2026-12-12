# Cloud Computer operations

Opensteer Account manages purchases and computer state. The Home provisioner
keeps Compute Engine instances, browser pools and DNS in sync with Account.

Use `node dist/cloud-computer-operator-main.js --help` in the Account image for
[operator commands](../apps/control-plane/src/cloud-computers/operator.ts) such as
`show <id>`. On a Home VM, use `sudo opensteer-home --help`.

## Setup

- Follow the [Compute Engine setup](../deploy/home-provisioner/google-compute.md)
  for networking, access and the disk snapshot schedule. Match the Home domain in
  [Account](../apps/control-plane/src/cloud-computers/config.ts) and the
  [provisioner](../apps/home-provisioner/src/config.ts). Give the provisioner DNS
  access to the relevant zones. Confirm the lease reports the pool network before
  starting Homes.
- Match the recurring Stripe price to the plan. Use a dedicated portal configuration
  with payment method updates and cancellation enabled and other changes disabled.
  Register the [events Account handles](../apps/control-plane/src/cloud-computers/stripe.ts)
  at `/v1/cloud-computers/stripe-webhook` on the Account origin.
- Configure [monitoring](../deploy/monitoring/README.md) and check
  [pool capacity](#no-free-backup-target-or-egress-endpoint) before checkout.

## Releases

### Publishing a Home release

1. Build and publish the [Home images](../deploy/container/docker-bake.hcl) for
   `linux/amd64` and `linux/arm64`. Pin their multi-platform digests.
2. Run `bash deploy/home/package-installer.sh /path/to/opensteer-home-installer.sh`.
   Publish the installer over HTTPS and record its SHA-256.
3. Update the feed at `OPENSTEER_CLOUD_COMPUTER_RELEASE_MANIFEST_URL` and Account's
   `OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON` with the same version, images and installer.
   Updates wait until the feed's `recipe.sha256` matches Account's `installerSha256`.

The [deployment verifier](../scripts/verify-home-deployment.mjs) runs the full
AMD64 journey on an x64 Linux host with `OPENSTEER_HOME_VERIFIER_TARGET=local`.

### Rolling out a pool release

Update `OPENSTEER_CLOUD_COMPUTER_POOL_RELEASE_JSON` and restart Account. Run
`pool-host-replace <host-id>` one host at a time. Wait for `pool-host-show <host-id>`
to report the new generation as `ready`. Profiles persist across replacement.
Open tabs close.

## Operations and recovery

### Setup that never becomes ready

Compare `show <id>` with Account and provisioner logs. On the VM, check
`journalctl -u opensteer-home-managed.service` and `sudo opensteer-home status`.
For a failed first install, correct the release before reissuing bootstrap.
For a previously ready Home, resolve the claim error and run `claim-retry <id>`
or [restore its disk](#restoring-a-homes-disk-from-a-snapshot).

### Expired bootstrap token

Check `bootstrapExpiresAt` in `show <id>`. For a Home that has never been ready,
`reissue-bootstrap <id>` starts a new generation. A previously dispatched VM
requires a fresh backup target.

### Restoring a Home's disk from a snapshot

A restore replaces the boot disk of the same VM. **All writes after the snapshot
are lost.** Confirm the recovery point with the owner. Choosing **Start new**
during recovery replaces the Home and prevents it from reconnecting.
Withdraw any faulty release before the next update check.

Set `PROJECT`, `ZONE`, `DISK_TYPE` and `DISK_SIZE_GB` from the provisioner
configuration. Use the computer ID (`cc_<uuid>`) for `ID` and the generation
from `show <id>` for `GEN`. In Bash, set `VM="os-${ID/_/-}-${GEN}"`.

1. Record `deploymentId` and `hostKeyFingerprint`. Choose a `READY` snapshot
   from before the problem and **after the last move and credential rotation**.
   Set `SNAPSHOT` to its name. Without a matching snapshot the old identity
   cannot be restored.

   ```sh
   gcloud compute snapshots list --project="$PROJECT" --sort-by=~creationTimestamp \
     --format='csv[no-heading](name,creationTimestamp,status,sourceDisk)' \
     | grep -E "/disks/os-${ID/_/-}-[0-9]+(-[a-z0-9]+)?\$"
   ```

2. Run `suspend <id> "Restoring the Home's disk"`. Wait for Account to report
   `suspended` and Compute Engine to report `TERMINATED`. Record the current boot
   disk name as `OLD_DISK`.
3. Create a disk at least as large as the source. Keep the VM name as the prefix
   so the provisioner can associate the disk and its snapshots with this Home.

   ```sh
   DISK="${VM}-r$(date -u +%Y%m%d%H%M)"
   gcloud compute disks create "$DISK" --project="$PROJECT" --zone="$ZONE" \
     --source-snapshot="$SNAPSHOT" --type="$DISK_TYPE" --size="${DISK_SIZE_GB}GB"
   gcloud compute disks describe "$DISK" --project="$PROJECT" --zone="$ZONE" \
     --format='value(guestOsFeatures[].type)'
   ```

   Confirm `UEFI_COMPATIBLE` is listed. If missing, recreate the new disk with
   `--guest-os-features=UEFI_COMPATIBLE` before proceeding.

4. Switch boot disks. Keep the old disk for recovery.

   ```sh
   gcloud compute instances detach-disk "$VM" --project="$PROJECT" --zone="$ZONE" --disk="$OLD_DISK"
   gcloud compute instances attach-disk "$VM" --project="$PROJECT" --zone="$ZONE" --disk="$DISK" --boot
   gcloud compute instances set-disk-auto-delete "$VM" --project="$PROJECT" --zone="$ZONE" \
     --disk="$DISK" --auto-delete
   ```

   If the VM itself is missing, recreate it using the [provisioner's instance
   settings](../apps/home-provisioner/src/google-compute.ts), original name,
   generation, labels, reserved address (`<VM>-ip`) and restored boot disk.
   Recreate a missing reservation with the matching name and labels.

5. Account connections, sessions and queued tasks also return to the snapshot
   date. Reapply subsequent revocations before running `unsuspend <id>`.
6. Confirm `show <id>` reports `ready` with the recorded identity, the Home
   reports `Claimed` and healthy services, and the restored disk has its
   [snapshot schedule](../deploy/home-provisioner/google-compute.md#4-snapshot-schedule-for-home-disks).
   If identity differs, keep the Home suspended and check the recovery point.
7. Have the owner review connected agents, sessions and queued tasks. Remove
   the old disk only after the owner confirms recovery.

### Upgrading the reconciler

Use one provisioner replica with `Recreate`. A clean stop releases the lease.
After an interruption, check `lease-show` for expiry. A rejected lease can
indicate overlapping admin, agent and relay ports.

### Untracked browser pool profile disk

Compare `pool-host-list` and `pool-host-show <host-id>` with the disk's
attachments and host label. Profile disks persist across replacements. Within
seven days of the alert, confirm ownership. Remove and record a disk only if
it is unattached, its host was deleted and Account shows no remaining slots.

### Second reconciler started by mistake

Return to one replica, stop any extra process and check `lease-show`.
Wait for the previous lease to expire before releasing it with `lease-release <holder>`.

### Provider rate limits

Check shared Compute Engine and Cloudflare quotas. Reduce `OPENSTEER_HOME_CONCURRENCY`
or increase `OPENSTEER_HOME_INTERVAL_MS` to space out requests.

### Account refusing the reconciler

Check the provisioner service account against `OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL`,
the Account URL against its public origin, and whether Cloud Computers are enabled.

### DNS or identity mismatch

Check the Home and wildcard app records for conflicts. If the Home identity
changed, leave DNS withdrawn and verify the VM generation and deployment.
Use [first-install recovery](#setup-that-never-becomes-ready) or
[disk recovery](#restoring-a-homes-disk-from-a-snapshot) as appropriate.

### App addresses, certificates, and domain cutover

For certificate issues, check `sudo opensteer-home logs gateway`, DNS, CAA
and reachability on ports 80 and 443, including IPv6 when enabled.

For a domain change, give the provisioner access to both zones. Set the new
`OPENSTEER_HOME_APPS_*` values and move the previous domain and zone into
`OPENSTEER_HOME_RETIRING_APPS_*`. Restart the provisioner, wait for its lease,
then update `OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN` and restart Account.
Rollback follows the same order with the domains reversed. To disable app
addresses, update Account first.

Check every page of the retiring zone's DNS records. Once no managed records
remain under the old domain, clear the retiring settings, restart the provisioner
and remove old zone access. Finish this before another cutover.

### Stripe outage during delete

Confirm `deletionRequestedAt` and the Stripe cancellation status. Once Stripe
recovers, allow the billing pass to retry or repeat the pending `delete <id>`.
For `account.billing.cancelled_late`, review renewals between the deletion request
and cancellation for a manual refund. Confirm deletion and backup purge before
rotating a target.

### Missed webhook

Check delivery to the Account webhook and the `account.billing.failed` logs.
After fixing delivery, use `checkout-list` and `billing-reconcile` to check
the result. Account deduplicates retried events by ID.

### No free backup target or egress endpoint

Check `backup-list` and `egress-list`. Add capacity or rotate entries marked
`needsRotation`. Each backup target requires a distinct principal and
non-overlapping prefix with version deletion enabled. Wait for `purgeComputerId`
to clear, retire the prior principal and use `backup-rotate` with a fresh prefix.
Change the proxy password at the provider before `egress-rotate`. Use
`egress-assign <computer-id>` for an active Home missing an endpoint.

### The account service is down

Check `/healthz`, the Account pods and logs in `opensteer-system`, database
connectivity, migrations and the public endpoint. Verify billing resumes
after recovery.

### The synthetic purchase failed

Check `step`, `detail` and `computerId` in the last two `synthetic.run.failed`
events. Follow [billing](#missed-webhook) for payment failures,
[setup](#setup-that-never-becomes-ready) for readiness failures or
[deletion](#stripe-outage-during-delete) for leftover computers.

### A Cloud Computer reports a problem

Compare `health` in `show <id>` with `sudo opensteer-home status` and
`sudo opensteer-home logs <service>`. If reports stopped, check VM state.

### A Cloud Computer keeps going down

Compare `phase`, `lastError` and `health` with provisioner logs and the
`opensteer-home-managed.service` and `opensteer-home-update.service` journals.

### Failed update and its rollback

Check `journalctl -u opensteer-home-update.service` and the affected service's
logs. Retry a transient failure with `sudo opensteer-home update --retry` or
publish a corrected release. Verify with `sudo opensteer-home status`.

`sudo opensteer-home rollback` switches releases and leaves database migrations
in place. If the old version cannot read the database, a pre-update dump or
[disk snapshot](#restoring-a-homes-disk-from-a-snapshot) restores the data
as of that backup.
