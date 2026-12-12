# Google Compute Engine for Opensteer Cloud Computers

Each provisioner manages one zone. If `home-provisioner.provider.wrong-zone`
appears, compare `OPENSTEER_HOME_GCP_ZONE` with the placement and ownership
of existing VMs before changing labels or resources.

## Project, VPC and IAM setup

The examples use `PROJECT` for the VM project, `REGION`, `NETWORK`, `SUBNET`,
`PROVISIONER_SA` for the service account, `IDENTITY_PROJECT` and `CLUSTER_PROJECT`.

### 1. APIs and Workload Identity

```sh
gcloud services enable compute.googleapis.com --project="$PROJECT"
gcloud services enable iamcredentials.googleapis.com --project="$IDENTITY_PROJECT"
gcloud iam service-accounts add-iam-policy-binding "$PROVISIONER_SA" \
  --project="$IDENTITY_PROJECT" --role=roles/iam.workloadIdentityUser \
  --member="serviceAccount:${CLUSTER_PROJECT}.svc.id.goog[opensteer-system/home-provisioner]"
kubectl annotate serviceaccount home-provisioner --namespace=opensteer-system \
  "iam.gke.io/gcp-service-account=$PROVISIONER_SA"
```

### 2. Network and browser pool

The subnet is for Homes and pool hosts. The provisioner needs a route to
the pool hosts' internal addresses from its own network. Set
`OPENSTEER_POOL_PROVISIONER_CIDR` to the provisioner's source range. Match
the pool ports to the deployment and [network policy](networkpolicy.yaml).

```sh
gcloud compute networks create "$NETWORK" --project="$PROJECT" \
  --subnet-mode=custom --bgp-routing-mode=regional
# IPv4-only subnet (for dual-stack, add: --stack-type=IPV4_IPV6 --ipv6-access-type=EXTERNAL):
gcloud compute networks subnets create "$SUBNET" --project="$PROJECT" \
  --network="$NETWORK" --region="$REGION" --range=10.40.0.0/20

# Cloud NAT (required because pool hosts use --no-address):
gcloud compute routers create "${NETWORK}-nat-router" --project="$PROJECT" \
  --network="$NETWORK" --region="$REGION"
gcloud compute routers nats create "${NETWORK}-nat" --project="$PROJECT" \
  --router="${NETWORK}-nat-router" --region="$REGION" \
  --auto-allocate-nat-external-ips --nat-all-subnet-ip-ranges

# Static Home ingress rules:
gcloud compute firewall-rules create opensteer-cloud-computers-v4 --project="$PROJECT" \
  --network="$NETWORK" --direction=INGRESS --priority=1000 --action=ALLOW \
  --rules=tcp:80,tcp:443 --source-ranges=0.0.0.0/0 \
  --target-tags=opensteer-cloud-computers \
  --description="Managed by the Opensteer Home provisioner"
# Dual-stack subnet only:
gcloud compute firewall-rules create opensteer-cloud-computers-v6 --project="$PROJECT" \
  --network="$NETWORK" --direction=INGRESS --priority=1000 --action=ALLOW \
  --rules=tcp:80,tcp:443 --source-ranges=::/0 \
  --target-tags=opensteer-cloud-computers \
  --description="Managed by the Opensteer Home provisioner"

# Static browser pool ingress rules:
gcloud compute firewall-rules create opensteer-pool-hosts-home --project="$PROJECT" \
  --network="$NETWORK" --direction=INGRESS --priority=1000 --action=ALLOW \
  --rules="tcp:${AGENT_PORT:-7310},tcp:${RELAY_PORT:-7312}" \
  --source-tags=opensteer-cloud-computers --target-tags=opensteer-pool-hosts \
  --description="Managed by the Opensteer Home provisioner (browser pool Home ingress)"
gcloud compute firewall-rules create opensteer-pool-hosts-admin --project="$PROJECT" \
  --network="$NETWORK" --direction=INGRESS --priority=1000 --action=ALLOW \
  --rules="tcp:${OPENSTEER_POOL_ADMIN_PORT:-7311}" \
  --source-ranges="$OPENSTEER_POOL_PROVISIONER_CIDR" --target-tags=opensteer-pool-hosts \
  --description="Managed by the Opensteer Home provisioner (browser pool admin ingress)"
```

### 3. External IP quota and organization policy

Allow for static and in-use addresses per Home, including suspended and
replacement VMs. Check the project's effective `compute.vmExternalIpAccess`
policy and regional quotas.

```sh
gcloud compute regions describe "$REGION" --project="$PROJECT" \
  --flatten='quotas[]' --filter='quotas.metric:(STATIC_ADDRESSES IN_USE_ADDRESSES)' \
  --format='table(quotas.metric,quotas.usage,quotas.limit)'
```

### 4. Snapshot schedule for Home disks

Create a regional schedule before starting the provisioner. Set
`OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE` to its name. This example uses
daily snapshots at 08:00 UTC with a 14-day retention setting.

```sh
gcloud compute resource-policies create snapshot-schedule opensteer-home-snapshots \
  --project="$PROJECT" --region="$REGION" \
  --description="Daily snapshots of Opensteer Home boot disks" \
  --daily-schedule --start-time=08:00 \
  --max-retention-days=14 \
  --on-source-disk-delete=keep-auto-snapshots \
  --storage-location="$REGION"
```

The provisioner checks the schedule at startup and attaches it to Home boot
disks. Check scheduled snapshot jobs separately in Cloud Monitoring.
Keeping snapshots after a disk replacement allows [recovery](../../docs/cloud-computer-operations.md#restoring-a-homes-disk-from-a-snapshot).
When a Cloud Computer is deleted, the provisioner removes its unused disks
and snapshots. Check project and tag recycle bin settings for any additional
retention after deletion.

### 5. Provisioner role and deployment

Save the role as `home-provisioner-role.yaml`. A private OS image in a
different project also requires `compute.images.useReadOnly` there.

```yaml
title: Opensteer Home Provisioner
stage: GA
includedPermissions:
  - compute.addresses.create
  - compute.addresses.delete
  - compute.addresses.get
  - compute.addresses.list
  - compute.addresses.setLabels
  - compute.addresses.use
  - compute.disks.addResourcePolicies
  - compute.disks.create
  - compute.disks.delete
  - compute.disks.get
  - compute.disks.list
  - compute.disks.setLabels
  - compute.disks.use
  - compute.firewalls.get
  - compute.globalOperations.get
  - compute.images.useReadOnly
  - compute.instances.create
  - compute.instances.delete
  - compute.instances.get
  - compute.instances.list
  - compute.instances.setLabels
  - compute.instances.setMetadata
  - compute.instances.setTags
  - compute.instances.start
  - compute.instances.stop
  - compute.regionOperations.get
  - compute.resourcePolicies.get
  - compute.resourcePolicies.use
  - compute.snapshots.delete
  - compute.snapshots.get
  - compute.snapshots.list
  - compute.subnetworks.get
  - compute.subnetworks.use
  - compute.subnetworks.useExternalIp
  - compute.zoneOperations.get
  - compute.zoneOperations.list
```

```sh
gcloud iam roles create opensteerHomeProvisioner --project="$PROJECT" \
  --file=home-provisioner-role.yaml
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:$PROVISIONER_SA" \
  --role="projects/$PROJECT/roles/opensteerHomeProvisioner"
```

Deploy the [provisioner](deployment.yaml) with its [network policy](networkpolicy.yaml).
The [provisioner configuration](../../apps/home-provisioner/src/config.ts)
and [Account configuration](../../apps/control-plane/src/cloud-computers/config.ts)
define the machine, disk, network and pool settings.

## Browser pool hosts

Check CPU, disk and Local SSD quota in the deployment zone. An existing pool
host retains its machine type and profile disk type. Switching to a series with
different disk requirements takes a new host. Account checks slot capacity
against usable profile disk space. See [pool replacement and disk recovery](../../docs/cloud-computer-operations.md#rolling-out-a-pool-release).
