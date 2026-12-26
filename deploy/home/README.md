# Opensteer Home on Linux

A self-hosted Home runs on Ubuntu 24.04 with systemd. For public HTTPS, point
the hostname at the server and open TCP ports 80 and 443. To use an existing
Cloud Computer, see [Your Linux workspace](../../docs/linux-workspace.md).

## Install

From a release checkout, install the dependencies and use the published image manifest.

```sh
sudo apt-get update
sudo apt-get install docker.io docker-compose-v2 docker-buildx jq git curl ca-certificates openssl util-linux iptables apparmor
sudo bash deploy/home/install.sh --manifest /root/opensteer-home-release.json home.example.com
```

For a local build, run these commands after installing the dependencies.

```sh
sudo bash deploy/home/build-images.sh /root/opensteer-home-release.json
sudo bash deploy/home/install.sh --local-images --manifest /root/opensteer-home-release.json home.example.com
```

The installer prints a setup link for the first owner. It lasts 24 hours.
`sudo opensteer-home setup-link` issues a new one while the Home is unclaimed.
A private trial with `--local` uses a local CA and requires reinstallation to
switch to public HTTPS.

## Configuration

See the [installer](install.sh) and `sudo opensteer-home --help` for available
options. The default configuration is `/etc/opensteer-home/config.env`.

- `OPENSTEER_HOME_RELEASE_MANIFEST_URL` sets the update feed. Manual updates
  and rollback use `sudo opensteer-home update` and `sudo opensteer-home rollback`.
- For app addresses, set `OPENSTEER_HOME_APP_HOST_SUFFIX` to a separate domain,
  point its wildcard DNS record at the Home and restart `opensteer-home`.
- `OPENSTEER_HOME_IPV6_ENABLED=true` enables IPv6 at installation.
- The [Compose file](compose.yaml) defines resource limits. The installer also
  supports a browser proxy and an optional problem report collector.

## Failed updates

Automatic database recovery requires support in both the installed updater and
the release it installs. An older updater still uses its original recovery procedure.

An update saves a copy of the database while the Home is running if the new release
has the same migrations. Otherwise it stops the Home before saving and checks
migrations offline. If a migration fails or the switch is interrupted before the new release becomes current,
the updater restores that copy before restarting the old Home. If recovery stops,
run `sudo opensteer-home start` to continue it. An update removes the temporary
database copies from the current and previous releases only when the Home was
running and the new release started successfully. If the Home was stopped or
its last start failed, the updater keeps the copies.

Once the new release is current it can take work. If startup fails at that point,
keep the database and repair the release or install a newer one. Manual rollback
changes the software only. An older release may be unable to read the new database.

## Backup and restore

Daily restic backups use four files in `/etc/opensteer-home/secrets/` with
mode `0600`. Keep independent copies of `backup_repository`, `backup_password`,
`backup_accessKeyId` and `backup_secretAccessKey`. Run `sudo opensteer-home backup`
to take a backup and `sudo opensteer-home snapshots` to list recovery points.

1. Prepare the destination with the same hostname, release and repository settings.
2. Permanently stop the source Home. The restore command relies on your confirmation.
3. Run `sudo opensteer-home restore --source-stopped [SNAPSHOT_ID]`. Add `--replace`
   only to overwrite a claimed Home.
4. Move DNS once `sudo opensteer-home status` reports healthy services.
5. Sign in again and review queued tasks. A backup cannot show which tasks already ran
   after it was taken. Cancel any you do not want to repeat. In Devices, choose **Resume**
   to release queued work and restart automations and messaging. Missed schedule times
   are skipped. Unsent replies in the backup have an unknown outcome and stay unsent.
6. Reconnect agents and sign in on each device you still trust. Pair browser extensions
   again. Tasks, files, memory and stored credentials remain as of the backup.

The restore runs `node dist/deployment-transfer.js restored` in the isolated Host image
before activating the new volumes. If this step fails, leave those volumes offline and
repeat the restore. Ordinary restarts and moves do not run this command.
