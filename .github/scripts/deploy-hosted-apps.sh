#!/usr/bin/env bash
# Independently release the publisher and edge from one reviewed commit.
# The worker contains the proxy used by all new server builds.
for arg in "$@"; do
  case "$arg" in
    -h|--help)
      printf '%s\n' \
        "Usage: bash .github/scripts/deploy-hosted-apps.sh SOURCE_SHA RELEASE_VERSION" \
        "       bash .github/scripts/deploy-hosted-apps.sh --preflight" \
        "Preflight checks the apps domain and BuildKit image digest locally." \
        "Builds and deploys the hosted-apps publisher and edge to Fly.io, then checks" \
        "each answers at its public address. Needs FLY_PUBLISHER_TOKEN and" \
        "FLY_EDGE_TOKEN, one Fly deploy token per app. Set FLY_BUILDKIT_TOKEN" \
        "to verify private-only BuildKit IP assignments before deployment."
      exit 0 ;;
  esac
done
set -euo pipefail

source=${1:-}
version=${2:-}
if [[ $source != --preflight ]]; then
  [[ $source =~ ^[0-9a-f]{40}$ ]] || { echo "Source must be a full commit SHA: $source" >&2; exit 1; }
  [[ -n $version ]] || { echo "A release version is required" >&2; exit 1; }
  for name in FLY_PUBLISHER_TOKEN FLY_EDGE_TOKEN; do
    [[ -n ${!name:-} ]] || { echo "$name is required" >&2; exit 1; }
  done
fi

root=$(git rev-parse --show-toplevel)
config="$root/deploy/hosted-apps"
app_of() { sed -n 's/^app = "\(.*\)"$/\1/p' "$config/$1.toml"; }
env_of() { sed -n "s/^ *$2 = \"\(.*\)\"$/\1/p" "$config/$1.toml"; }
publisher_app=$(app_of publisher)
edge_app=$(app_of edge)
buildkit_app=$(app_of buildkit)
buildkit_image=$(env_of buildkit image)
[[ -n $buildkit_app && $buildkit_image =~ ^[^[:space:]@]+@sha256:[0-9a-f]{64}$ ]] ||
  { echo "buildkit.toml must name an app and pin its image by SHA-256 digest" >&2; exit 1; }
publish_host=$(env_of publisher HOSTED_APPS_PUBLISH_HOST)
domain=$(env_of edge HOSTED_APPS_DOMAIN)
[[ -n $publisher_app && -n $edge_app && -n $publish_host && -n $domain ]] ||
  { echo "deploy/hosted-apps is missing an app name, publish host or domain" >&2; exit 1; }

[[ $domain == "$(env_of publisher HOSTED_APPS_DOMAIN)" ]] ||
  { echo "Publisher and edge must serve the same apps domain" >&2; exit 1; }
# Check the same private-suffix rules and data as Account before any provider call.
(
  cd "$root"
  pnpm exec tsx -e '
    import { appsDomainTrialWarningMessage, validateCloudComputerAppsDomain } from "./packages/control-plane-protocol/src/app-host-domain.ts";
    const [appsDomain, issuer] = process.argv.slice(1);
    try {
      const trial = process.env.OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL ?? "0";
      if (trial !== "0" && trial !== "1") throw new Error("OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL must be 0 or 1");
      const { isTrial } = validateCloudComputerAppsDomain({
        appsDomain, otherDomains: [new URL(issuer).hostname], trial: trial === "1",
        envName: "HOSTED_APPS_DOMAIN", trialEnvName: "OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL"
      });
      if (isTrial) console.warn(appsDomainTrialWarningMessage(appsDomain));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  ' "$domain" "$(env_of publisher HOSTED_APPS_ACCOUNT_ISSUER)"
)
if [[ $source == --preflight ]]; then
  echo "Domain preflight passed for $domain"
  exit 0
fi

# The publisher and edge tokens are scoped to their own apps. Only a separate
# BuildKit token can verify Flycast assignments. Fail closed on unknown types.
if [[ -n ${FLY_BUILDKIT_TOKEN:-} ]]; then
  if ! FLY_API_TOKEN=$FLY_BUILDKIT_TOKEN flyctl ips list --app "$buildkit_app" --json |
    jq -se 'length == 1 and (.[0] | type == "array" and length > 0 and all(.[]; (.Type // .type) == "private_v6"))' >/dev/null; then
    echo "Cannot verify private-only Flycast IPs for $buildkit_app. Check for public IPs." >&2
    exit 1
  fi
fi

# A rerun of an older workflow must not roll app publishing back.
# An app never deployed has no configuration to show yet.
if ! current=$(FLY_API_TOKEN=$FLY_PUBLISHER_TOKEN flyctl config show --app "$publisher_app"); then
  [[ ${HOSTED_APPS_BOOTSTRAP:-} == 1 ]] || { echo "Cannot read live publisher configuration" >&2; exit 1; }
  current='{}'
fi
live=$(jq -er '.env.OPENSTEER_SOURCE_REVISION // "unstamped"' <<<"$current")
if [[ $live == unstamped ]]; then
  [[ ${HOSTED_APPS_BOOTSTRAP:-} == 1 ]] || { echo "Set HOSTED_APPS_BOOTSTRAP=1 for an initial release" >&2; exit 1; }
  live=
fi
if [[ -n $live ]]; then
  status=0
  git merge-base --is-ancestor "$live" "$source" || status=$?
  if ((status == 1)); then
    echo "Live app publishing runs $live, which $source does not contain; leaving it."
    exit 0
  fi
  ((status == 0)) || { echo "Cannot compare $source with live $live" >&2; exit 1; }
fi

if [[ $(git rev-parse HEAD) != "$source" ]] || ! git -C "$root" diff --quiet HEAD --; then
  echo "Check out the requested revision with a clean working tree" >&2
  exit 1
fi
derived=$(cd "$root" && node scripts/release-version.cjs "$source")
[[ $derived == "$version" ]] ||
  { echo "Requested version differs from derived source version $derived" >&2; exit 1; }
# Both images and both Fly configs must come from the reviewed commit. Local
# untracked or ignored files can otherwise enter the Docker build context.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Keep the local engine and Buildx discoverable without copying registry credentials.
docker_config=${DOCKER_CONFIG:-"$HOME/.docker"}/config.json
if [[ -z ${DOCKER_HOST:-} ]]; then
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
  if [[ $endpoint == unix://* ]]; then export DOCKER_HOST="$endpoint"; fi
fi
export DOCKER_CONFIG="$work/docker"
mkdir "$work/source" "$DOCKER_CONFIG"
if [[ -f $docker_config ]]; then
  jq '{cliPluginsExtraDirs: (.cliPluginsExtraDirs // [])}' "$docker_config" > "$DOCKER_CONFIG/config.json"
fi
git -C "$root" archive "$source" | tar -x -C "$work/source"
# The committed manifest records the base version. Stamp only the archived copy.
jq --arg version "$derived" '.version = $version' "$work/source/package.json" > "$work/manifest"
mv "$work/manifest" "$work/source/package.json"
root="$work/source"
config="$root/deploy/hosted-apps"

# Builds one image for an app's registry and prints its digest reference.
push() {
  local app=$1 token=$2
  shift 2
  local tag="registry.fly.io/$app:$source"
  # Bash clears errexit inside command substitution. Never inspect an old tag on failure.
  FLY_API_TOKEN=$token flyctl auth docker >&2 || return 1
  docker build --platform linux/amd64 --build-arg OPENSTEER_RELEASE_VERSION="$version" \
    --build-arg OPENSTEER_SOURCE_REVISION="$source" --tag "$tag" "$@" >&2 || return 1
  docker push "$tag" >&2 || return 1
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$tag" |
    grep -E -m1 "^registry[.]fly[.]io/$app@sha256:[0-9a-f]{64}$"
}

# Polls a public address until it answers as expected; Fly's proxy and certificates settle after
# a deploy.
answers() {
  local what=$1
  shift
  for _ in $(seq 1 30); do
    if "$@"; then return 0; fi
    sleep 5
  done
  echo "$what did not answer as expected" >&2
  return 1
}
# A role's own health answer, which no other server on the name gives.
healthy_as() {
  curl -fsS --max-time 10 "$1/healthz" | jq -e --arg role "$2" '.ok == true and .role == $role' >/dev/null
}
# An app address no app holds is refused by the edge itself, behind Fly's proxy.
refused_by_edge() {
  [[ $(curl -sS --max-time 10 -o /dev/null -w '%{http_code} %header{fly-request-id}' "$1") =~ ^404\ .+ ]]
}

publisher_ref=$(push "$publisher_app" "$FLY_PUBLISHER_TOKEN" \
  --file "$root/deploy/container/Containerfile" --target hosted-apps-worker "$root")
edge_ref=$(push "$edge_app" "$FLY_EDGE_TOKEN" \
  --file "$root/deploy/container/Containerfile" --target hosted-apps "$root")

# The publisher migrates the database the edge reads, so it goes first.
FLY_API_TOKEN=$FLY_PUBLISHER_TOKEN flyctl deploy --config "$config/publisher.toml" \
  --image "$publisher_ref" --ha=false \
  --env OPENSTEER_SOURCE_REVISION="$source" --wait-timeout 10m --yes
answers "The publisher at https://$publish_host" healthy_as "https://$publish_host" publisher

FLY_API_TOKEN=$FLY_EDGE_TOKEN flyctl deploy --config "$config/edge.toml" \
  --image "$edge_ref" --ha=false --env OPENSTEER_SOURCE_REVISION="$source" --wait-timeout 10m --yes
answers "The edge at https://$edge_app.fly.dev" healthy_as "https://$edge_app.fly.dev" edge
answers "The edge at https://release-check.$domain" refused_by_edge "https://release-check.$domain/"
echo "App publishing runs $source: publisher $publisher_ref, edge $edge_ref"
