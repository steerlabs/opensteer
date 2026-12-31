#!/usr/bin/env bash
# Rolls the hosted Account service to one image built from a main commit.
# Usage: deploy-account.sh <registry/control-plane@sha256:digest|--release|--build> <source-sha>
#
# By default, renders deploy/account and substitutes every @PLACEHOLDER@ from
# environment variables (plus @ACCOUNT_IMAGE@ and @SOURCE_REVISION@ from args).
# Set ACCOUNT_DEPLOY_DIR to render a private Kustomize overlay (e.g., from
# opensteer-infra) instead of the public deploy/account template.
for arg in "$@"; do
  case "$arg" in
    -h|--help)
      printf '%s\n' \
        "Usage: bash .github/scripts/deploy-account.sh REGISTRY/CONTROL-PLANE@sha256:DIGEST|--release|--build SOURCE_SHA" \
        "Renders and deploys the hosted Account Kubernetes workload and waits for rollout." \
        "--release selects the configured Account image using the release environment." \
        "--build only builds and pushes that image, for a later --release to find." \
        "Set ACCOUNT_DEPLOY_DIR to use a private Kustomize overlay."
      exit 0 ;;
  esac
done
set -euo pipefail
umask 077
# Check the value before inserting it into the generated Account ConfigMap.
export OPENSTEER_ACCOUNT_COOKIE_STAGE=${OPENSTEER_ACCOUNT_COOKIE_STAGE:-move}
case "$OPENSTEER_ACCOUNT_COOKIE_STAGE" in
  prepare|move|only-new) ;;
  *) echo "Invalid Account cookie stage" >&2; exit 1 ;;
esac
descriptor=${ACCOUNT_EXTENSION_CONFIG:-}
unset ACCOUNT_EXTENSION_CONFIG

image=$1
source=$2
namespace=opensteer-system
pinned() {
  [[ $1 =~ ^[a-zA-Z0-9._:/-]+@sha256:[0-9a-f]{64}$ ]] || { echo "Image must be pinned by digest" >&2; exit 1; }
}
# Tags are immutable: a rerun, or a release after --build, reuses the image built for this commit.
build_image() {
  gcloud auth configure-docker "${ACCOUNT_ARTIFACT_IMAGE%%/*}" --quiet
  gcloud artifacts docker images describe "$ACCOUNT_ARTIFACT_IMAGE:$source" >/dev/null 2>&1 && return
  # Only some main commits become Betas. Import the last available Account cache by digest.
  # A newer untagged manifest can be an attestation with no image layers.
  local digest cache=()
  if digest=$(gcloud artifacts docker images list "$ACCOUNT_ARTIFACT_IMAGE" \
      --include-tags --filter='tags:*' --sort-by=~updateTime --limit=1 --format='value(version)' 2>/dev/null) &&
      [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]; then
    cache=(--cache-from "$ACCOUNT_ARTIFACT_IMAGE@$digest")
  fi
  docker build --file deploy/container/Containerfile --target control-plane \
    --build-arg BUILDKIT_INLINE_CACHE=1 ${cache[@]+"${cache[@]}"} \
    --platform linux/amd64 --build-arg OPENSTEER_RELEASE_VERSION="$VERSION" \
    --build-arg OPENSTEER_SOURCE_REVISION="$source" --tag "$ACCOUNT_ARTIFACT_IMAGE:$source" .
  docker push "$ACCOUNT_ARTIFACT_IMAGE:$source"
}
[[ $image == --release || $image == --build ]] || pinned "$image"
[[ $source =~ ^[0-9a-f]{40}$ ]] || { echo "Source must be a full commit SHA: $source" >&2; exit 1; }
if [[ $image == --build ]]; then
  build_image
  exit
fi
if [[ -n ${ACCOUNT_CLOUD_SQL_PRIVATE_IP:-} ]]; then
  node -e 'if (!require("node:net").isIPv4(process.env.ACCOUNT_CLOUD_SQL_PRIVATE_IP)) {
    console.error("ACCOUNT_CLOUD_SQL_PRIVATE_IP must be an IPv4 address");
    process.exit(1);
  }'
fi

root=$(git rev-parse --show-toplevel)
deploy_dir=${ACCOUNT_DEPLOY_DIR:-"$root/deploy/account"}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
# Check the live deployment before building and again before the first write.
snapshot() {
  if ! kubectl -n "$namespace" get deployment account --ignore-not-found -o json > "$1" 2>/dev/null; then
    echo "Cannot read the live Account deployment" >&2
    return 1
  fi
}
snapshot "$work/live.json"
extension=$(ACCOUNT_EXTENSION_CONFIG=$descriptor node "$(dirname "${BASH_SOURCE[0]}")/account-extension.mjs" "$work" "$image" "$source" "$deploy_dir")
unset descriptor
live=$(jq -r '.metadata.annotations["opensteer.dev/source-revision"] // ""' "$work/live.json")
if [[ -n $live ]]; then
  # A rerun of an older workflow must not roll the Account back.
  [[ $live =~ ^[0-9a-f]{40}$ ]] || { echo "Invalid live Account source" >&2; exit 1; }
  status=0
  git merge-base --is-ancestor "$live" "$source" || status=$?
  if ((status == 1)); then
    status=0
    git merge-base --is-ancestor "$source" "$live" || status=$?
    if ((status == 0)); then
      echo "Live Account runs $live, newer than $source. leaving it."
      exit 0
    fi
    if ((status == 1)); then
      echo "Live Account $live and requested source $source have diverged" >&2
      exit 1
    fi
  fi
  ((status == 0)) || { echo "Cannot compare $source with live $live" >&2; exit 1; }
fi

# The optional provider is a separate image. Always release the normal Account.
if [[ $image == --release ]]; then
  build_image
  digest=$(gcloud artifacts docker images describe "$ACCOUNT_ARTIFACT_IMAGE:$source" --format='value(image_summary.digest)')
  image="$ACCOUNT_ARTIFACT_IMAGE@$digest"
fi
pinned "$image"

kustomize_dir=$deploy_dir
# Substitute placeholders BEFORE kustomize runs when rendering a self-contained directory
# (including the default deploy/account) so configMapGenerator hashes the real rendered values.
if ACCOUNT_IMAGE=$image SOURCE_REVISION=$source DEPLOY_DIR=$deploy_dir STAGED_DIR="$work/stage" node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const srcDir = process.env.DEPLOY_DIR;
  const stageDir = process.env.STAGED_DIR;
  const token = /@([A-Z][A-Z0-9_]*)@/g;
  const isTemplateFile = (name) => /\.(?:ya?ml|env|properties)$/iu.test(name);
  const kustomizationPath = path.join(srcDir, "kustomization.yaml");
  const kustomizationText = fs.existsSync(kustomizationPath)
    ? fs.readFileSync(kustomizationPath, "utf8")
    : "";
  // Overlays referencing parent paths (e.g. ../base) stay in place so relative paths resolve.
  if (/(?:^|\s)\.\.\//m.test(kustomizationText)) process.exit(2);
  let hasPlaceholders = false;
  const scan = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(full);
      else if (entry.isFile() && isTemplateFile(entry.name)) {
        token.lastIndex = 0;
        if (token.test(fs.readFileSync(full, "utf8"))) hasPlaceholders = true;
      }
    }
  };
  scan(srcDir);
  if (!hasPlaceholders) process.exit(2);
  fs.cpSync(srcDir, stageDir, { recursive: true });
  const missing = new Set();
  const substituteDir = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        substituteDir(full);
      } else if (entry.isFile() && isTemplateFile(entry.name)) {
        const input = fs.readFileSync(full, "utf8");
        const output = input.replace(token, (match, name) => {
          const value = process.env[name];
          if (typeof value === "string" && value.length > 0) return value;
          missing.add(name);
          return match;
        });
        if (output !== input) fs.writeFileSync(full, output);
      }
    }
  };
  substituteDir(stageDir);
  if (missing.size > 0) {
    console.error("Missing Account deploy template values: " + [...missing].sort().join(", "));
    process.exit(1);
  }
'; then
  kustomize_dir="$work/stage"
else
  stage_status=$?
  ((stage_status == 2)) || exit "$stage_status"
fi
if [[ -n $extension ]]; then
  [[ $kustomize_dir == "$work/stage" ]] || exit 1
  kustomize_dir=$work
fi

kube() {
  if [[ -z $extension ]]; then
    kubectl "$@"
  elif [[ $1 == kustomize ]]; then
    kubectl "$@" 2>/dev/null || { echo "Managed Account render failed" >&2; return 1; }
  elif ! kubectl "$@" >/dev/null 2>&1; then
    # A Kubernetes error or a patch diagnostic can contain the entire descriptor.
    echo "Managed Account release failed" >&2
    return 1
  fi
}

rendered="$work/rendered.yaml"
kube kustomize "$kustomize_dir" | ACCOUNT_IMAGE=$image SOURCE_REVISION=$source node -e '
  const fs = require("node:fs");
  const input = fs.readFileSync(0, "utf8");
  const missing = new Set();
  const output = input.replace(/@([A-Z][A-Z0-9_]*)@/g, (match, name) => {
    const value = process.env[name];
    if (typeof value === "string" && value.length > 0) return value;
    missing.add(name);
    return match;
  });
  if (missing.size > 0) {
    console.error("Missing Account deploy template values: " + [...missing].sort().join(", "));
    process.exit(1);
  }
  process.stdout.write(output);
' > "$rendered"
snapshot "$work/checked.json"
# Docker builds can outlast another deployment. Ignore status-only changes,
# but never apply a plan for a different release or a replaced deployment.
if ! jq -en --slurpfile before "$work/live.json" --slurpfile after "$work/checked.json" '
  def release: map({uid: .metadata.uid, generation: .metadata.generation,
    source: .metadata.annotations["opensteer.dev/source-revision"],
    extension: .metadata.annotations["opensteer.dev/account-extension"],
    key: .metadata.annotations["opensteer.dev/account-extension-key"],
    connection: .metadata.annotations["opensteer.dev/account-extension-connection"],
    second: .metadata.annotations["opensteer.dev/account-extension-second-connection"], template: .spec.template});
  ($before | release) == ($after | release)' >/dev/null 2>&1; then
  echo "Live Account changed during release preparation. Retry the release." >&2
  exit 1
fi
# A rollout may commit public migrations before the new pods become ready.
# Establish a healthy public rollback target before first mounting a provider.
# Deployment annotations alone survive a rollout undo. Inspect the pod too.
previous=$(jq -nr --slurpfile checked "$work/checked.json" '
  $checked[] | select(.metadata.uid and .metadata.generation and
    (.status.observedGeneration >= .metadata.generation) and
    (.spec.replicas > 0) and (.spec.replicas == .status.replicas) and
    (.spec.replicas == .status.updatedReplicas) and
    (.spec.replicas == .status.availableReplicas)) |
  .metadata.annotations["deployment.kubernetes.io/revision"] // empty')
if [[ -n $extension ]] && ! jq -en --slurpfile checked "$work/checked.json" \
    --arg image "$image" --arg previous "$previous" '
  ($checked | length == 1) and ($checked[0].spec.template.spec |
    any(.volumes[]?; .name == "account-extension-key") or
    (($previous | test("^[1-9][0-9]*$")) and
      any(.containers[]?; .name == "account" and .image == $image)))' >/dev/null; then
  echo "Roll out this public Account image and verify readiness before enabling the extension." >&2
  exit 1
fi
if [[ -n $live ]]; then
  # A rollback restores the old pod spec without kubectl's record of it. Record what is live, or
  # this apply cannot remove fields a rollback brought back (such as retired secret files).
  jq '{apiVersion, kind, metadata: {name: .metadata.name, namespace: .metadata.namespace,
      labels: .metadata.labels, annotations: (.metadata.annotations // {} | del(
        ."kubectl.kubernetes.io/last-applied-configuration", ."deployment.kubernetes.io/revision"))},
      spec}' "$work/live.json" |
    kube apply set-last-applied --create-annotation=true -f -
  # The cluster refuses some files that render well, such as a CPU request below its minimum. Ask it
  # for the whole file while the running Account is still as it was. The question needs the record
  # above, as the apply does: both work out from it what to remove. A first install has no
  # namespace to ask in.
  if ! kube apply --dry-run=server -f - < "$rendered"; then
    echo "The cluster would refuse this Account. The running Account was not changed." >&2
    exit 1
  fi
fi

kube apply -f - < "$rendered"

if ! kube -n "$namespace" rollout status deployment/account --timeout=10m; then
  # Older migrators reject unknown migration names, even for additive DDL.
  # Keep the remaining ready replicas when the prior image cannot safely restart.
  if [[ -z $live || ! $previous =~ ^[1-9][0-9]*$ ]] ||
     ! git --no-replace-objects diff --quiet "$live" "$source" -- ':(glob)apps/control-plane/src/**/*migration*.ts'; then
    echo "Account rollout failed. No verified rollback across this schema or deployment change. Repair forward." >&2
    exit 1
  fi
  # Never undo a replacement deployment, a no-op apply or a concurrent release.
  if ! snapshot "$work/failed.json" || ! jq -en \
      --slurpfile before "$work/checked.json" --slurpfile failed "$work/failed.json" \
      --arg source "$source" --arg image "$image" --arg previous "$previous" '
    $failed[0] | .metadata.uid == $before[0].metadata.uid and
    .metadata.annotations["opensteer.dev/source-revision"] == $source and
    (.metadata.annotations["deployment.kubernetes.io/revision"] | tonumber) == (($previous | tonumber) + 1) and
    any(.spec.template.spec.containers[]?; .name == "account" and .image == $image)' >/dev/null 2>&1; then
    echo "Account rollout failed. Cannot confirm the failed revision. Refusing an automatic undo." >&2
    exit 1
  fi
  echo "Account rollout failed. Restoring the previous pod template." >&2
  if ! kube -n "$namespace" rollout undo deployment/account --to-revision="$previous" ||
     ! kube -n "$namespace" rollout status deployment/account --timeout=10m; then
    echo "Account recovery did not confirm a healthy rollout. Inspect the deployment and repair forward." >&2
    exit 1
  fi
  echo "The previous Account template is ready. The attempted release failed." >&2
  exit 1
fi

# The standard policy is a self-contained, already substituted resource. Only
# remove the old rule once all replacement pods are ready. A failed cleanup
# leaves the new pods in place and can be retried with the same withdrawal.
if [[ $extension == withdraw ]]; then
  snapshot "$work/ready.json"
  if ! jq -en --slurpfile before "$work/checked.json" --slurpfile ready "$work/ready.json" \
      --arg source "$source" '
    $ready[0] | .metadata.uid and .metadata.uid == $before[0].metadata.uid and
    .metadata.annotations["opensteer.dev/source-revision"] == $source and
    (.metadata.annotations["opensteer.dev/account-extension-connection"] == null) and
    all(.spec.template.spec.volumes[]?; .name != "account-extension-connection")' >/dev/null 2>&1; then
    echo "Account changed during withdrawal. Leaving the network policy in place." >&2
    exit 1
  fi
  kube apply -f - < "$work/stage/network-policy.yaml"
fi
