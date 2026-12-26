# Check Account and edge requests

Use a cluster with [Pod bursting](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/pod-bursting-gke).
Confirm the context and set `EDGE_NAMESPACE` to the router namespace. Roll Account first.
For each rollout set `ns` and `app` to the namespace and Deployment name
(`opensteer-system` and `account`, then `$EDGE_NAMESPACE` and `edge-router`).
Check both replicas are ready and read the effective resources on the newest Pod.

```sh
kubectl -n "$ns" rollout status "deployment/$app" --timeout=10m
kubectl -n "$ns" get pods -l "app.kubernetes.io/name=$app" --sort-by=.metadata.creationTimestamp \
  -o custom-columns='POD:.metadata.name,READY:.status.containerStatuses[*].ready,NAME:.spec.containers[*].name,REQUESTS:.spec.containers[*].resources.requests,LIMITS:.spec.containers[*].resources.limits'
```

Expect Account at 250m / 512Mi with limits 500m / 1Gi and Caddy at 250m / 512Mi
with limits 500m / 512Mi. Stop and restore the previous requests if admission
changes those values or either Deployment fails to reach two ready replicas.

Once Account passes, patch the separately managed router from the repository root.
Repeat the check, then renew one existing sign-in.

```sh
kubectl -n "${EDGE_NAMESPACE:?}" patch deployment/edge-router --type=strategic --patch-file deploy/gateway/edge-router-requests.patch.yaml
```

If a check fails, restore only the requests, keeping the deployed images.

```sh
kubectl -n opensteer-system set resources deployment/account -c account --requests=cpu=500m,memory=1Gi &&
  kubectl -n "${EDGE_NAMESPACE:?}" set resources deployment/edge-router -c caddy --requests=cpu=500m
```
