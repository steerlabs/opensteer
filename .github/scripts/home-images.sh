#!/usr/bin/env bash
set -euo pipefail
usage="Usage: home-images.sh build|promote|publish /abs/directory
The container images a Cloud Computer's Home runs, and its installer, for one release.
  build OUT     from this checkout: OUT/images/NAME.tar, OUT/home/{home.json,opensteer-home.sh}
  promote OUT   for a Stable: OUT/home as its insider (INSIDER_TAG) has it, if it has one
  publish DIR   pushes the images the published release TAG names, from the archives a run built"
case ${1:-} in -h | --help) printf '%s\n' "$usage"; exit 0 ;; esac
repo=steerlabs/opensteer
registry=ghcr.io/steerlabs
names=(host gateway channel-runtime)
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
  for name in "${names[@]}"; do
    outputs+=(--set "home-$name.output=type=oci,dest=$out/images/$name.tar")
  done
  docker buildx create --name home-images --driver docker-container --driver-opt "image=$buildkit" > /dev/null
  REGISTRY=$registry TAG=$VERSION RELEASE_VERSION=$VERSION SOURCE_REVISION=$SHA \
    SOURCE_URL="https://github.com/$repo" CACHE_BACKEND=none CACHE_EXPORT=false DOCKERHUB_MIRROR=mirror.gcr.io \
    docker buildx bake --builder home-images --allow "fs.write=$out/images" \
    --file deploy/container/docker-bake.hcl --set 'home-*.platform=linux/amd64' "${outputs[@]}" \
    "${names[@]/#/home-}"
  for name in "${names[@]}"; do
    digest=$(digest_of "$out/images/$name.tar")
    images=$(jq -c --arg name "$name" --arg image "$registry/opensteer-home-$name:$VERSION@$digest" \
      '. + {($name): $image}' <<< "$images")
  done
  bash deploy/home/package-installer.sh "$out/home/opensteer-home.sh"
  write_home "$(jq -c --argjson restore "$(restore_facts)" '{images: ., restore: $restore}' <<< "$images")" "$out/home"
}

promote() {
  local out=$1 name digest
  gh release download "$INSIDER_TAG" --repo "$repo" --pattern release.json --dir "$work"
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
  gh release download "$INSIDER_TAG" --repo "$repo" --pattern opensteer-home.sh --dir "$out/home"
  (cd "$out/home" && jq -r '.assets["opensteer-home.sh"] + "  opensteer-home.sh"' "$work/release.json" | shasum -a 256 --check --strict)
  write_home "$(jq -c .home "$work/release.json")" "$out/home"
}

# The archives may come from an earlier run: when the Account failed after the draft, a later run
# publishes that same draft. Whatever is found here still has to have the digests the release names.
archives() { # DIR
  local id
  id=$(gh api --paginate "repos/$repo/actions/artifacts?name=home-images-$VERSION&per_page=100" --jq '.artifacts[]
    | select((.expired | not) and .workflow_run.head_branch == "main" and .workflow_run.head_repository_id == .workflow_run.repository_id)
    | [.created_at, .id] | @tsv' | sort | tail -n 1 | cut -f2)
  [[ $id =~ ^[0-9]+$ ]] || fail "No run left the images of $VERSION."
  gh api "repos/$repo/actions/artifacts/$id/zip" > "$work/images.zip"
  mkdir -p "$1"
  unzip -q "$work/images.zip" -d "$1"
  rm -f -- "$work/images.zip"
}

publish() {
  local dir=$1 name image digest
  curl -fsSL --retry 3 -o "$work/release.json" "https://github.com/$repo/releases/download/$TAG/release.json"
  jq -e --arg tag "$TAG" --arg sha "$SHA" --arg version "$VERSION" \
    '.tag == $tag and .sourceSha == $sha and .version == $version' "$work/release.json" > /dev/null ||
    fail "$TAG is not the release this run published."
  if ! jq -e .home "$work/release.json" > /dev/null; then
    echo "::notice::$TAG went out without Home images."
    return
  fi
  archives "$dir"
  for name in "${names[@]}"; do
    image=$(jq -er --arg name "$name" '.home.images[$name]' "$work/release.json")
    [[ $image == "$registry/opensteer-home-$name:$VERSION@$(digest_of "$dir/$name.tar")" ]] ||
      fail "$TAG names another $name image."
  done
  skopeo login --authfile "$work/auth.json" --username "$GITHUB_ACTOR" --password-stdin "${registry%%/*}" <<< "$GH_TOKEN"
  for name in "${names[@]}"; do
    skopeo copy --authfile "$work/auth.json" --preserve-digests "oci-archive:$dir/$name.tar" \
      "docker://$registry/opensteer-home-$name:$VERSION"
  done
  rm -f -- "$work/auth.json"
  for name in "${names[@]}"; do
    digest=$(jq -er --arg name "$name" '.home.images[$name] | split("@")[1]' "$work/release.json")
    public "$name" "$digest" ||
      fail "Nobody can fetch opensteer-home-$name without a login. An organization owner sets its visibility under Packages."
  done
}

case ${1:-} in
  build | promote | publish)
    [[ $# == 2 && $2 == /* ]] || fail "$usage"
    "$1" "$2"
    ;;
  *) fail "$usage" ;;
esac
