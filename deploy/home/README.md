# Opensteer Home on Linux

A self-hosted Home runs on Ubuntu 24.04 with systemd. For public HTTPS, point
the hostname at the server and open TCP ports 80 and 443.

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

Settings are in `/etc/opensteer-home/config.env`. See `sudo opensteer-home --help`
for commands, including `update` and `rollback`.

- `OPENSTEER_HOME_RELEASE_MANIFEST_URL` sets the update feed.
- For app addresses, set `OPENSTEER_HOME_APP_HOST_SUFFIX` to a separate domain,
  point its wildcard DNS record at the Home and restart `opensteer-home`.
- `OPENSTEER_HOME_IPV6_ENABLED=true` enables IPv6 at installation.

## Backup and restore

Daily restic backups use four files in `/etc/opensteer-home/secrets/` with
mode `0600`. Keep independent copies of `backup_repository`, `backup_password`,
`backup_accessKeyId` and `backup_secretAccessKey`. Each backup stops the Home while
it copies the data. `sudo opensteer-home backup` takes one now, and
`sudo opensteer-home snapshots` lists them.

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

If a restore fails, it removes the new data and puts the previous Home back, unless it
says recovery is pending.
