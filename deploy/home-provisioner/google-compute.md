# Google Compute Engine for Opensteer Cloud Computers

Use a dedicated Compute project and VPC per production cell (never share staging or multi-purpose projects). Enable Cloud Audit Logs (Data Access) before onboarding users. Each provisioner deployment manages one Compute zone; keep `OPENSTEER_HOME_GCP_ZONE` fixed while managed VMs exist.

If `home-provisioner.provider.wrong-zone` logs a stray VM outside the configured zone, either delete it **only after confirming it holds no Home data or browser profiles** (`gcloud compute instances delete "$VM" --project="$PROJECT" --zone="$ZONE"`), drop its label (`gcloud compute instances remove-labels "$VM" --project="$PROJECT" --zone="$ZONE" --labels=opensteer-managed-by`), or restore `OPENSTEER_HOME_GCP_ZONE`.

## Project, VPC, and IAM setup

Set `PROJECT` (VM project), `REGION`, `NETWORK`, `SUBNET`, `PROVISIONER_SA` (GCP service account accepted by Account), `IDENTITY_PROJECT`, and `CLUSTER_PROJECT`.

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

### 2. Custom VPC, subnet, Cloud NAT, and static firewall rules

Keep Account, the provisioner, and all non-Home/non-pool machines **out** of this subnet (every Home's firewall allows TCP to the subnet on the pool agent/relay ports). Pre-create the static ingress rules once so the runtime provisioner role needs only `compute.firewalls.get` (no firewall mutation).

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

Verify no other ingress rules exist in the VPC (`gcloud compute firewall-rules list --project="$PROJECT" --filter="network~'/networks/${NETWORK}$' AND direction=INGRESS"`). Run `home-provisioner` in the same VPC (or peered/VPC-native GKE) so it reaches pool hosts' internal admin IPv4. If you change `OPENSTEER_POOL_ADMIN_PORT` from `7311`, update the pool admin egress port in [networkpolicy.yaml](./networkpolicy.yaml) too.

### 3. External IP quota and org policy

Budget 1 static + 1 in-use external IPv4 per VM plus headroom for suspended VMs and replacements:

```sh
gcloud compute regions describe "$REGION" --project="$PROJECT" \
  --flatten='quotas[]' --filter='quotas.metric:(STATIC_ADDRESSES IN_USE_ADDRESSES)' \
  --format='table(quotas.metric,quotas.usage,quotas.limit)'
```

To request a quota increase, use the quota ID for the required metric and its regional dimension.

```sh
gcloud services enable cloudquotas.googleapis.com --project="$PROJECT"
gcloud beta quotas info list --service=compute.googleapis.com --project="$PROJECT"
gcloud beta quotas preferences create --project="$PROJECT" \
  --service=compute.googleapis.com --quota-id="$QUOTA_ID" \
  --preferred-value="$ADDRESS_LIMIT" --dimensions="region=$REGION"
```

Check the effective policy with `gcloud org-policies describe compute.vmExternalIpAccess --effective --project="$PROJECT"`. If an inherited policy blocks external IPs, ask an organization policy administrator to apply this override on the dedicated Compute project.

```sh
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
cat > home-external-ip-policy.yaml <<EOF_POLICY
name: projects/$PROJECT_NUMBER/policies/compute.vmExternalIpAccess
spec:
  rules:
    - allowAll: true
EOF_POLICY
gcloud org-policies set-policy home-external-ip-policy.yaml
```

### 4. Provisioner custom IAM role

Save as `home-provisioner-role.yaml` (if using a private OS image in another project, also grant `compute.images.useReadOnly` there; Home VMs attach no service account):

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

Deploy `home-provisioner` with [deployment.yaml](./deployment.yaml) and [networkpolicy.yaml](./networkpolicy.yaml). All environment variables and defaults are defined in `apps/home-provisioner/src/config.ts` and `apps/control-plane/src/config.ts` (set Account's `OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE=default` to delegate Home sizing to the provisioner, and `OPENSTEER_CLOUD_COMPUTER_IPV6=on` for dual-stack subnets).

## Browser pool hosts

Confirm C4 CPU, Hyperdisk, and Local SSD quota in the target zone.

- **Machine & disk series constraint:** C4 (`c4-standard-16-lssd`, default) accepts **Hyperdisk only** (`hyperdisk-balanced`); N2 (`n2-standard-8`) accepts **Persistent Disk only** (`pd-balanced`/`pd-ssd`). A pool host keeps its creation machine type and its durable profile disk keeps its disk type, so you cannot migrate an N2 host to C4 in place — retire old hosts and create new ones under the new series.
- **Capacity sizing:** On `c4-standard-16-lssd` (60 GiB RAM) with 3,072 MiB guests, reserving 10% host OS + 1,536 MiB egress slice leaves room for **12 simultaneous in-memory browsers** (`OPENSTEER_CLOUD_COMPUTER_POOL_SLOTS_PER_HOST=12` for zero oversubscription; `15` is the measured oversubscription point keeping >80% single-browser speed via Local SSD parking). Account enforces `slotsPerHost * profileMib <= 90%` of `profileDiskSizeGb`.
- **Failure & replacement:** Unenrolled hosts auto-replace up to twice; enrolled hosts never auto-replace (recover manually with `pool-host-replace <host-id>`, which stops running browsers to move the durable profile disk so they cold-start with profiles intact). Durable profile disks are never auto-deleted (see [docs/cloud-computer-operations.md](../../docs/cloud-computer-operations.md), "Untracked browser pool profile disk").
