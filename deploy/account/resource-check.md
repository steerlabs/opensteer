# Check what the Account requests

Use a cluster with [Pod bursting](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/pod-bursting-gke)
and confirm the context. After the rollout, check that both replicas are ready
and read the effective resources on the newest Pod.

```sh
kubectl -n opensteer-system rollout status deployment/account --timeout=10m
kubectl -n opensteer-system get pods -l app.kubernetes.io/name=account --sort-by=.metadata.creationTimestamp \
  -o custom-columns='POD:.metadata.name,READY:.status.containerStatuses[*].ready,NAME:.spec.containers[*].name,REQUESTS:.spec.containers[*].resources.requests,LIMITS:.spec.containers[*].resources.limits'
```

Expect Account at 400m / 512Mi with limits 500m / 1Gi. It can't request less
CPU: the two replicas must run on different nodes, and Autopilot then refuses a
Pod that requests less than 500m in all. The database proxy beside it has 100m.

Stop and restore the previous requests if admission changes those values or the
Deployment fails to reach two ready replicas. This keeps the deployed images.

```sh
kubectl -n opensteer-system set resources deployment/account -c account --requests=cpu=500m,memory=1Gi
```
