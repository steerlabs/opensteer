# Alerts for Opensteer's own services

Google Cloud Monitoring policies for Account (`apps/control-plane`), `home-provisioner`, and Cloud Computers. Each policy names its event (`apps/control-plane/src/server/events.ts`, `apps/home-provisioner/src/http.ts`, `scripts/synthetic-cloud-computer.mjs`) and runbook section in [docs/cloud-computer-operations.md](../../docs/cloud-computer-operations.md), pinned by `apps/control-plane/src/server/monitoring-files.test.ts`. Three `page-*.yaml` policies page immediately; `digest-*.yaml` policies send at most once per day.

## Dead-man heartbeats

Point each URL at any external dead-man check that accepts HTTP GET:

| Environment variable                       | Sent after successful pass        | Period | Grace  |
| ------------------------------------------ | --------------------------------- | ------ | ------ |
| `OPENSTEER_CLOUD_COMPUTER_HEARTBEAT_URL`   | Account billing/watch pass (60 s) | 1 min  | 10 min |
| `OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL` | Provisioner tick (10 s)           | 1 min  | 10 min |
| `OPENSTEER_SYNTHETIC_HEARTBEAT_URL`        | Synthetic purchase CronJob (6 h)  | 6 h    | 7 h    |

## Setup and apply

Create notification channels once per project (e.g. email for digest; phone/SMS/webhook for paging):

```sh
gcloud beta monitoring channels create --project="$PROJECT" \
  --display-name="Opensteer digest" --type=email --channel-labels=email_address=ops@example.com
gcloud beta monitoring channels list --project="$PROJECT" --format='value(name,displayName)'
```

Apply policies once per project (see `deploy/monitoring/apply.sh --help`):

```sh
PROJECT=opensteer-production ACCOUNT_HOST=account.opensteer.com \
PAGE_CHANNEL=projects/opensteer-production/notificationChannels/111 \
DIGEST_CHANNEL=projects/opensteer-production/notificationChannels/222 \
  deploy/monitoring/apply.sh
```

Validate policy files locally with gcloud's Python runtime before applying:

```sh
"$(gcloud info --format='value(basic.python_location)')" deploy/monitoring/validate.py
```
