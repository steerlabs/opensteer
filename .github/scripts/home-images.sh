#!/usr/bin/env bash
set -euo pipefail
runner_file=opensteer-runner-linux-amd64.tar.gz
usage="Usage: home-images.sh build|stage|promote /abs/directory
The container images a Cloud Computer's Home runs, and its installer, for one release.
  build OUT     from this checkout: OUT/images/NAME.tar, OUT/home/{home.json,opensteer-home.sh}
  promote OUT   for a Stable: OUT/home as its insider (INSIDER_TAG) has it, if it has one
  stage OUT     push these local images and prepare OUT/home/release.json for signing"
case ${1:-} in -h | --help) printf '%s\n' "$usage"; exit 0 ;; esac
repo=steerlabs/opensteer
registry=ghcr.io/steerlabs
names=(host gateway channel-runtime)
# The browser a Cloud Computer can run beside its Home. The list names these apart from the others,
# which tells an Account that this release knows how. Nobody else is given or fetches them.
browsers=(browser-runtime browser-egress)
# The builder writes OCI archives, so an image has its digest before anything is pushed.
buildkit=mirror.gcr.io/moby/buildkit:v0.27.0@sha256:054d632d0d7e94b11cdc6048674773499a5170cf7d8ce0c326daaff6be43c8e0
fail() { echo "$*" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

digest_of() {
  local digest
  digest=$(skopeo inspect --format '{{.Digest}}' "oci-archive:$1")
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || fail "No digest for $1."
  printf '%s\n' "$digest"
}

# Whether anybody can fetch opensteer-home-NAME by its DIGEST: as a new Home does it, without a login.
public() { # NAME DIGEST
  local token
  token=$(curl -fsS --retry 3 "https://ghcr.io/token?scope=repository:steerlabs/opensteer-home-$1:pull" | jq -er .token) &&
    [[ sha256:$(curl -fsS --retry 3 -H "Authorization: Bearer $token" -H 'Accept: application/vnd.oci.image.manifest.v1+json' \
      "https://ghcr.io/v2/steerlabs/opensteer-home-$1/manifests/$2" | shasum -a 256 | cut -d' ' -f1) == "$2" ]]
}

write_home() { # HOME_JSON HOME_DIR
  jq -n --arg version "$VERSION" --arg sha "$SHA" --argjson home "$1" \
    --arg installer "$(shasum -a 256 "$2/opensteer-home.sh" | cut -d' ' -f1)" \
    '{version: $version, sourceSha: $sha, installerSha256: $installer} + $home' > "$2/home.json"
}

# What it takes to bring this Home back from a copy, as this checkout says it.
restore_facts() {
  local database postgres
  database=$(sed -nE 's/^export const restoreReadThrough = "([0-9]{4}_[a-z0-9_]+)";$/\1/p' packages/database/src/deployment-adoption.ts)
  postgres=$(sed -nE 's/^    image: (postgres:[^ ]+@sha256:[0-9a-f]{64})$/\1/p' deploy/home/compose.yaml)
  [[ $database =~ ^[0-9]{4}_[a-z0-9_]+$ ]] || fail "No single restoreReadThrough in this checkout."
  [[ $postgres =~ ^postgres:[a-z0-9.-]+@sha256:[0-9a-f]{64}$ ]] || fail "No single PostgreSQL image in the Home's recipe."
  jq -cn --arg database "$database" --arg postgres "$postgres" '{database: $database, postgres: $postgres}'
}

build() {
  local out=$1 name digest images='{}' outputs=()
  mkdir -p "$out/images" "$out/home"
  for name in "${names[@]}" "${browsers[@]}"; do
    outputs+=(--set "home-$name.output=type=oci,dest=$out/images/$name.tar")
  done
  docker buildx create --name home-images --driver docker-container --driver-opt "image=$buildkit" > /dev/null
  REGISTRY=$registry TAG=$VERSION RELEASE_VERSION=$VERSION SOURCE_REVISION=$SHA \
    SOURCE_URL="https://github.com/$repo" CACHE_BACKEND=none CACHE_EXPORT=false DOCKERHUB_MIRROR=mirror.gcr.io \
    docker buildx bake --builder home-images --allow "fs.write=$out/images" \
    --file deploy/container/docker-bake.hcl --set 'home-*.platform=linux/amd64' "${outputs[@]}" \
    "${names[@]/#/home-}" "${browsers[@]/#/home-}"
  for name in "${names[@]}" "${browsers[@]}"; do
    digest=$(digest_of "$out/images/$name.tar")
    images=$(jq -c --arg name "$name" --arg image "$registry/opensteer-home-$name:$VERSION@$digest" \
      '. + {($name): $image}' <<< "$images")
  done
  bash deploy/home/package-installer.sh "$out/home/opensteer-home.sh"
  write_home "$(jq -c --argjson restore "$(restore_facts)" '
    (with_entries(select(.key | startswith("browser-")))) as $own |
    {images: with_entries(select(.key | startswith("browser-") | not)), restore: $restore, ownBrowser: $own}' \
    <<< "$images")" "$out/home"
}

promote() {
  local out=$1 name digest
  gh release download "$INSIDER_TAG" --repo "$repo" --pattern release.json --dir "$work"
  if [[ $INSIDER_TAG == home-v* ]]; then
    gh release download "$INSIDER_TAG" --repo "$repo" --pattern release.json.sigstore.json --dir "$work"
    pnpm exec tsx scripts/check-release-proof.ts "$work/release.json" "$work/release.json.sigstore.json"
    jq -e --arg tag "$INSIDER_TAG" '.tag == $tag and .channel == "beta" and
      .home.guard == "passed"' "$work/release.json" > /dev/null ||
      fail "Home list is for another release or failed its checks."
  fi
  if ! jq -e .home "$work/release.json" > /dev/null; then
    echo "::notice::$INSIDER_TAG has no Home images, so neither has this Stable."
    return
  fi
  jq -e --arg version "$VERSION" --arg sha "$SHA" '.version == $version and .sourceSha == $sha' \
    "$work/release.json" > /dev/null || fail "$INSIDER_TAG is not this release."
  # A Stable pushes nothing itself, so its insider's images have to be there.
  for name in "${names[@]}"; do
    digest=$(jq -er --arg name "$name" '.home.images[$name] | split("@")[1]' "$work/release.json")
    public "$name" "$digest" || fail "$INSIDER_TAG names a $name image nobody can fetch."
  done
  mkdir -p "$out/home"
  for name in opensteer-home.sh "$runner_file"; do
    if [[ $name == "$runner_file" ]]; then
      jq -e '.home.runner' "$work/release.json" >/dev/null || continue
      jq -e --arg name "$name" '.home.runner.sha256 == .assets[$name]' "$work/release.json" >/dev/null ||
        fail "The Runner digest differs from the release asset."
    fi
    gh release download "$INSIDER_TAG" --repo "$repo" --pattern "$name" --dir "$out/home"
    (cd "$out/home" && jq -r --arg name "$name" '.assets[$name] + "  " + $name' "$work/release.json" | shasum -a 256 --check --strict)
  done
  # No Cloud Computer is given a desktop release, so its list says nothing of a browser beside the Home.
  write_home "$(jq -c '.home | del(.guard, .ownBrowser)' "$work/release.json")" "$out/home"
}

# No cross-run artifact lookup. Sign exactly the digests we just checked on this builder.
stage() {
  local dir=$1/images home=$1/home name digest image pid pids=()
  [[ $TAG == "home-v$VERSION" ]] || fail "Expected a Home tag."
  jq -e --arg sha "$SHA" --arg version "$VERSION" \
    --arg installer "$(shasum -a 256 "$home/opensteer-home.sh" | cut -d' ' -f1)" \
    '.sourceSha == $sha and .version == $version and .installerSha256 == $installer and .restore != null' \
    "$home/home.json" > /dev/null || fail "This is not the Home we built."
  # Only a conclusive trial can consume a version. Account holds signed failures.
  jq -e '.guard as $g | any("passed", "migration", "startup", "data", "gateway"; . == $g)' \
    "$home/home.json" >/dev/null || fail "Missing or inconclusive Home trial."
  jq --arg tag "$TAG" --arg runner "$runner_file" 'if .guard == "passed" then . else del(.runner, .ownBrowser) end | {
    channel:"beta", $tag, version, sourceSha,
    assets: ({"opensteer-home.sh":.installerSha256} +
      if .runner then {($runner):.runner.sha256} else {} end),
    home: del(.version,.sourceSha,.installerSha256)
  }' "$home/home.json" > "$home/release.json"
  if ! jq -e '.guard == "passed"' "$home/home.json" >/dev/null; then
    echo "::warning::The Home trial failed. Publishing its signed verdict only."
    return 0
  fi
  for name in "${names[@]}" "${browsers[@]}"; do
    image=$(jq -er --arg name "$name" '(.images + .ownBrowser)[$name]' "$home/home.json")
    digest=$(digest_of "$dir/$name.tar")
    [[ $image == "$registry/opensteer-home-$name:$VERSION@$digest" ]] || fail "Another $name image."
  done
  skopeo login --authfile "$work/auth.json" --username "$GITHUB_ACTOR" --password-stdin "${registry%%/*}" <<< "$GH_TOKEN"
  for name in "${names[@]}" "${browsers[@]}"; do
    skopeo copy --authfile "$work/auth.json" --preserve-digests "oci-archive:$dir/$name.tar" \
      "docker://$registry/opensteer-home-$name:$VERSION" &
    pids+=("$!")
  done
  local failed=false
  for pid in "${pids[@]}"; do wait "$pid" || failed=true; done
  rm -f -- "$work/auth.json"
  [[ $failed == false ]] || fail "A Home image push failed."
  for name in "${names[@]}"; do
    digest=$(jq -er --arg name "$name" '.images[$name] | split("@")[1]' "$home/home.json")
    public "$name" "$digest" || fail "Nobody can fetch opensteer-home-$name without a login."
  done
  # A new package is private until somebody opens it. That must not stop a Home for everybody else.
  for name in "${browsers[@]}"; do
    digest=$(jq -er --arg name "$name" '.ownBrowser[$name] | split("@")[1]' "$home/home.json")
    public "$name" "$digest" && continue
    echo "::warning::Nobody can fetch opensteer-home-$name without a login. This release runs no browser beside a Home."
    jq 'del(.home.ownBrowser)' "$home/release.json" > "$work/release.json"
    cp "$work/release.json" "$home/release.json"
    break
  done
}

case ${1:-} in
  build | stage | promote)
    [[ $# == 2 && $2 == /* ]] || fail "$usage"
    "$1" "$2"
    ;;
  *) fail "$usage" ;;
esac
