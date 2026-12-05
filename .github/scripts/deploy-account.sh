#!/usr/bin/env bash
# Rolls the hosted Account service to one image built from a main commit.
# Usage: deploy-account.sh <registry/control-plane@sha256:digest> <source-sha>
#
# By default, renders deploy/account and substitutes every @PLACEHOLDER@ from
# environment variables (plus @ACCOUNT_IMAGE@ and @SOURCE_REVISION@ from args).
# Set ACCOUNT_DEPLOY_DIR to render a private Kustomize overlay (e.g., from
# opensteer-infra) instead of the public deploy/account template.
for arg in "$@"; do
  case "$arg" in
    -h|--help)
      printf '%s\n' \
        "Usage: bash .github/scripts/deploy-account.sh REGISTRY/CONTROL-PLANE@sha256:DIGEST SOURCE_SHA" \
        "Renders and deploys the hosted Account Kubernetes workload and waits for rollout." \
        "Set ACCOUNT_DEPLOY_DIR to use a private Kustomize overlay."
      exit 0 ;;
  esac
done
set -euo pipefail

image=$1
source=$2
namespace=opensteer-system
[[ $image =~ @sha256:[0-9a-f]{64}$ ]] || { echo "Image must be pinned by digest: $image" >&2; exit 1; }
[[ $source =~ ^[0-9a-f]{40}$ ]] || { echo "Source must be a full commit SHA: $source" >&2; exit 1; }
if [[ -n ${ACCOUNT_CLOUD_SQL_PRIVATE_IP:-} ]]; then
  node -e 'if (!require("node:net").isIPv4(process.env.ACCOUNT_CLOUD_SQL_PRIVATE_IP)) {
    console.error("ACCOUNT_CLOUD_SQL_PRIVATE_IP must be an IPv4 address");
    process.exit(1);
  }'
fi

live=$(kubectl -n "$namespace" get deployment account --ignore-not-found \
  -o jsonpath='{.metadata.annotations.opensteer\.dev/source-revision}')
if [[ -n $live ]]; then
  # A rerun of an older workflow must not roll the Account back.
  status=0
  git merge-base --is-ancestor "$live" "$source" || status=$?
  if ((status == 1)); then
    echo "Live Account runs $live, which $source does not contain; leaving it."
    exit 0
  fi
  ((status == 0)) || { echo "Cannot compare $source with live $live" >&2; exit 1; }
fi

if [[ -n $live ]]; then
  # A rollback restores the old pod spec without kubectl's record of it. Record what is live, or
  # this apply cannot remove fields a rollback brought back (such as retired secret files).
  kubectl -n "$namespace" get deployment account -o json |
    jq '{apiVersion, kind, metadata: {name: .metadata.name, namespace: .metadata.namespace,
      labels: .metadata.labels, annotations: (.metadata.annotations // {} | del(
        ."kubectl.kubernetes.io/last-applied-configuration", ."deployment.kubernetes.io/revision"))},
      spec}' |
    kubectl apply set-last-applied --create-annotation=true -f -
fi

root=$(git rev-parse --show-toplevel)
deploy_dir=${ACCOUNT_DEPLOY_DIR:-"$root/deploy/account"}
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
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
    console.error(`Missing Account deploy template values: ${[...missing].sort().join(", ")}`);
    process.exit(1);
  }
'; then
  kustomize_dir="$work/stage"
else
  stage_status=$?
  ((stage_status == 2)) || exit "$stage_status"
fi
rendered="$work/rendered.yaml"
kubectl kustomize "$kustomize_dir" | ACCOUNT_IMAGE=$image SOURCE_REVISION=$source node -e '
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
    console.error(`Missing Account deploy template values: ${[...missing].sort().join(", ")}`);
    process.exit(1);
  }
  process.stdout.write(output);
' > "$rendered"
kubectl apply -f - < "$rendered"

if ! kubectl -n "$namespace" rollout status deployment/account --timeout=10m; then
  # The previous release is still serving; put its pods back and report the failure.
  kubectl -n "$namespace" rollout undo deployment/account
  exit 1
fi
