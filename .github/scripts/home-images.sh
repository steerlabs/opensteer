#!/usr/bin/env bash
# The container images a Cloud Computer's Home runs, and its installer, for one release.
#   build OUT     from this checkout: OUT/images/NAME.tar, OUT/home/{home.json,opensteer-home.sh}
#   promote OUT   for a Stable: OUT/home as its insider (INSIDER_TAG) has it, if it has one
#   publish DIR   pushes DIR/NAME.tar once the published release TAG names exactly those images
set -euo pipefail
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

write_home() { # IMAGES_JSON HOME_DIR
  jq -n --arg version "$VERSION" --arg sha "$SHA" --argjson images "$1" \
    --arg installer "$(shasum -a 256 "$2/opensteer-home.sh" | cut -d' ' -f1)" \
    '{version: $version, sourceSha: $sha, images: $images, installerSha256: $installer}' > "$2/home.json"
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
  write_home "$images" "$out/home"
}

promote() {
  local out=$1
  gh release download "$INSIDER_TAG" --repo "$repo" --pattern release.json --dir "$work"
  if ! jq -e .home "$work/release.json" > /dev/null; then
    echo "::notice::$INSIDER_TAG has no Home images, so neither has this Stable."
    return
  fi
  jq -e --arg version "$VERSION" --arg sha "$SHA" '.version == $version and .sourceSha == $sha' \
    "$work/release.json" > /dev/null || fail "$INSIDER_TAG is not this release."
  mkdir -p "$out/home"
  gh release download "$INSIDER_TAG" --repo "$repo" --pattern opensteer-home.sh --dir "$out/home"
  (cd "$out/home" && jq -r '.assets["opensteer-home.sh"] + "  opensteer-home.sh"' "$work/release.json" | shasum -a 256 --check --strict)
  write_home "$(jq -c .home.images "$work/release.json")" "$out/home"
}

publish() {
  local dir=$1 name image digest token
  curl -fsSL --retry 3 -o "$work/release.json" "https://github.com/$repo/releases/download/$TAG/release.json"
  jq -e --arg tag "$TAG" --arg sha "$SHA" '.tag == $tag and .sourceSha == $sha' "$work/release.json" > /dev/null ||
    fail "$TAG is not the release these images were built for."
  for name in "${names[@]}"; do
    image=$(jq -er --arg name "$name" '.home.images[$name]' "$work/release.json")
    [[ $image == "$registry/opensteer-home-$name:"*"@$(digest_of "$dir/$name.tar")" ]] ||
      fail "$TAG names another $name image."
  done
  skopeo login --authfile "$work/auth.json" --username "$GITHUB_ACTOR" --password-stdin "${registry%%/*}" <<< "$GITHUB_TOKEN"
  for name in "${names[@]}"; do
    image=$(jq -er --arg name "$name" '.home.images[$name]' "$work/release.json")
    skopeo copy --authfile "$work/auth.json" --preserve-digests "oci-archive:$dir/$name.tar" "docker://${image%@*}"
  done
  rm -f -- "$work/auth.json"
  # As a new Home does it: by digest and without a login.
  for name in "${names[@]}"; do
    digest=$(jq -er --arg name "$name" '.home.images[$name] | split("@")[1]' "$work/release.json")
    token=$(curl -fsS --retry 3 "https://ghcr.io/token?scope=repository:steerlabs/opensteer-home-$name:pull" | jq -er .token) &&
      [[ sha256:$(curl -fsS --retry 3 -H "Authorization: Bearer $token" -H 'Accept: application/vnd.oci.image.manifest.v1+json' \
        "https://ghcr.io/v2/steerlabs/opensteer-home-$name/manifests/$digest" | shasum -a 256 | cut -d' ' -f1) == "$digest" ]] ||
      fail "Nobody can fetch opensteer-home-$name without a login. An organization owner sets its visibility under Packages."
  done
}

case ${1:-} in
  build | promote | publish)
    [[ $# == 2 && $2 == /* ]] || fail "Usage: home-images.sh $1 /abs/directory"
    "$1" "$2"
    ;;
  *) fail 'Usage: home-images.sh build|promote|publish /abs/directory' ;;
esac
