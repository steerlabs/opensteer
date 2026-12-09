# Opensteer Home on Linux

Self-host Opensteer Home on Linux (Ubuntu 24.04 LTS with systemd is the supported base). Point a public DNS record at the host and expose TCP 80 and 443 for automatic HTTPS certificates.

Run `bash deploy/home/opensteer-home --help`, `bash deploy/home/build-images.sh --help`, and `bash deploy/home/package-installer.sh --help` for full CLI flags.

## Prerequisites (Ubuntu 24.04)

Ubuntu's `docker.io` does not include Compose v2; install both plus required utilities (AppArmor is needed for Codex's unprivileged user-namespace profile):

```bash
sudo apt-get update && sudo apt-get install docker.io docker-compose-v2 docker-buildx jq git curl ca-certificates openssl util-linux iptables apparmor
```

## Install

From a release checkout (`git clone` of a release tag):

**Published images** (manifest has `version` and `images` map of the six services; only the Opensteer release owner pushes to `ghcr.io/steerlabs/opensteer-home-*`):

```bash
sudo bash deploy/home/install.sh --manifest /root/opensteer-home-release.json home.example.com
```

**Locally built images:**

```bash
sudo bash deploy/home/build-images.sh /root/opensteer-home-release.json
sudo bash deploy/home/install.sh --local-images --manifest /root/opensteer-home-release.json home.example.com
```

**Private network trial (self-signed Caddy CA):** pass `--local` to `install.sh` (phones and connected agents will not trust the CA; there is no in-place switch from `--local` to public TLS).

Open the printed 24-hour setup link to create the first owner (reissue while unclaimed with `sudo opensteer-home setup-link`). A Home installed outside `/etc/opensteer-home` is operated via `<dir>/opensteer-home`.

## Join a Linux server to an existing Home

To add a Linux server as a task-execution computer of an existing Home (rather than hosting a Home), open **Settings → Devices → Add a device → Linux server** in the Home and run the printed command (a Mac Home must have Remote access on). Engine sign-ins live on that server separately from the Home. Enable **Temporary** for ephemeral machines (runs with `--rm`, removed 10 minutes after disconnect).

## Operator configuration (`/etc/opensteer-home/config.env`)

- **Scheduled updates:** set `OPENSTEER_HOME_RELEASE_MANIFEST_URL='https://...'` (managed Cloud Computers fetch their feed from Account automatically). Update manually with `sudo opensteer-home update [MANIFEST.json]` or `sudo opensteer-home rollback`. Do not run unrelated containers under the Home's Compose project name (`--remove-orphans` removes them on rollback).
- **App addresses (`https://<appkey>.<suffix>`):** disabled by default. Set `OPENSTEER_HOME_APP_HOST_SUFFIX='apps.example.net'` (lowercase DNS, <= 226 chars; never the Home's own hostname, a parent of it, or a name under it: a Home at `home.example.com` uses a suffix like `apps.example.net`), point a DNS-only wildcard `*.<suffix>` (`A` / `AAAA`) at the Home, and restart (`sudo systemctl restart opensteer-home`). Per-app certs count against the CA's weekly domain quota (e.g. Let's Encrypt 50 certs / 7 days).
- **IPv6:** set `OPENSTEER_HOME_IPV6_ENABLED=true` before install to publish IPv6 Compose ports (IPv4 only by default).
- **Resource caps (BYO only; Cloud Computers size automatically from RAM/CPU and require >= 3,584 MiB RAM):** `OPENSTEER_HOME_RUNNER_CPUS` (4), `OPENSTEER_HOME_RUNNER_MEMORY` (8 GiB), `OPENSTEER_HOME_BROWSER_CPUS` (2), `OPENSTEER_HOME_BROWSER_MEMORY` (4 GiB). Host/Postgres cap at 2 CPU / 2 GiB each; Caddy/egress/channel-runtime at 1 CPU / 512 MiB each (total ceilings 17.5 GiB).
- **Browser static egress proxy (BYO):** pass `OPENSTEER_BROWSER_EGRESS_UPSTREAM_URL`, `OPENSTEER_BROWSER_EGRESS_UPSTREAM_USERNAME`, and `OPENSTEER_BROWSER_EGRESS_UPSTREAM_PASSWORD_FILE` at install. Task shells still use the VM's public IP; this is a browser setting, not a shell firewall boundary.
- **CA roots:** Home Node services use Node's built-in roots and the container's system roots. The Home CLI loads only its explicit set of release Compose files. In a service's environment, `OPENSTEER_SYSTEM_CERTIFICATES=off` disables system roots. Explicit `NODE_EXTRA_CA_CERTS` still apply.
- **Health problem reports (BYO):** off by default. To forward the 15-minute `Settings → General → Problems` report to your collector (`POST /v1/problem-reports`), set `OPENSTEER_HOME_PROBLEM_REPORTS_URL` (`https://`, or numeric loopback `127.0.0.0/8` / `[::1]`) and `OPENSTEER_HOME_PROBLEM_REPORTS_TOKEN` (16–512 printable chars; verify `Authorization: Bearer <token>` on your collector).

## Backup and restore (self-hosted Linux Homes)

Managed Cloud Computers do not install the host-level restic backup timer: Compute Engine takes scheduled snapshots of their disk (see [Restoring a Home's disk from a snapshot](../../docs/cloud-computer-operations.md#restoring-a-homes-disk-from-a-snapshot)).

On a self-hosted Linux Home, daily restic backups run automatically once these mode-`0600` files exist in root-only `/etc/opensteer-home/secrets/` (keep independent copies off the VM):

- `backup_repository` (e.g. `s3:https://s3.example.com/bucket/home`)
- `backup_password` (restic password)
- `backup_accessKeyId`, `backup_secretAccessKey` (S3 credentials)

Run manually: `sudo opensteer-home backup`, `sudo opensteer-home snapshots`.

To restore on a destination prepared with the same hostname and release:

1. Permanently stop the source Home first (`--source-stopped` is an operator acknowledgement, not a fence).
2. Configure the repository secret files (or `RESTIC_*_FILE` / `AWS_*_FILE` overrides).
3. Run `sudo opensteer-home restore --source-stopped [SNAPSHOT_ID]` (add `--replace` if overwriting a claimed Home; block in-flight claims during cutover).
4. Move DNS once `sudo opensteer-home status` is healthy.

## Cloud Computer address (managed Homes)

A Cloud Computer is reached at its Opensteer's one stable address, `https://connect-<deployment id>.<connect domain>`, the same address a Mac main computer has, so a Change between them needs no new sign-in.
The Host supervises the connector itself; there is no extra Compose service:

- The `host` image carries a pinned `cloudflared` at `/usr/local/bin/cloudflared` (`deploy/container/Containerfile`).
- Once the Home is claimed, the Host asks the Account for the route's token for its own loopback listener (`http://127.0.0.1:<port>`), writes it to a `0600` file under the container's temporary directory (never into the data directory, a backup, or a move), and runs `cloudflared tunnel run --token-file`.
- The Host reports the route ready or offline from the connector's `/ready` endpoint on a loopback metrics port, every Connect liveness interval.
- A Host whose computer has been superseded stops the connector at once; the next main computer holds the same address with a new token.

## Publishing a managed Home release (release owner)

1. Build and push all six `home` images in `deploy/container/docker-bake.hcl` for both `linux/amd64` and `linux/arm64`.
2. Pin the multi-arch manifest-list `@sha256:` digests in the Home release manifest.
3. Package and publish the standalone installer with its SHA-256: `bash deploy/home/package-installer.sh /path/to/opensteer-home-installer.sh`.
4. Verify one `linux/amd64` Home end to end on an x64 Linux host with `OPENSTEER_HOME_VERIFIER_TARGET=local pnpm exec tsx scripts/verify-home-deployment.mjs`. The default Colima target runs the ARM64 journey and only builds AMD64 images.
