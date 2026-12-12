# Service alerts

[Cloud Computer operations](../../docs/cloud-computer-operations.md) covers the
[alert policies](policies/). Pages send immediately. Digest notifications are
limited to once a day per policy.

Set up paging and digest notification channels in the Google Cloud project.
Run `deploy/monitoring/apply.sh --help` for inputs. The [script](apply.sh)
creates the uptime check, metric and policies once per project. Update existing
policies in place.

## Heartbeats

These optional URLs receive an HTTP GET after successful runs. The intervals
below are example settings for the external monitor.

| Environment variable                       | Period | Grace  |
| ------------------------------------------ | ------ | ------ |
| `OPENSTEER_CLOUD_COMPUTER_HEARTBEAT_URL`   | 1 min  | 10 min |
| `OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL` | 1 min  | 10 min |
| `OPENSTEER_SYNTHETIC_HEARTBEAT_URL`        | 6 h    | 7 h    |

To check the policy files locally, run the [validator](validate.py) with
the Google Cloud CLI's Python runtime.

```sh
"$(gcloud info --format='value(basic.python_location)')" deploy/monitoring/validate.py
```
