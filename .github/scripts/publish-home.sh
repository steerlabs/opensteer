#!/usr/bin/env bash
set -euo pipefail
usage="Usage: publish-home.sh /absolute/home-directory
Check the signed Home list and its files, then publish or finish the draft for TAG."
case ${1:-} in -h|--help) echo "$usage"; exit 0 ;; esac
[[ $# == 1 && $1 == /* ]] || { echo "$usage" >&2; exit 1; }
dir=$1
repo=steerlabs/opensteer
[[ $TAG == "home-v$VERSION" && $SHA =~ ^[a-f0-9]{40}$ && $LIST =~ ^[a-f0-9]{64}$ ]]
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
[[ $(sha "$dir/release.json") == "$LIST" ]]
pnpm exec tsx scripts/check-release-proof.ts "$dir/release.json" "$dir/release.json.sigstore.json"
files=("$dir/release.json" "$dir/release.json.sigstore.json" "$dir/opensteer-home.sh")
runner=opensteer-runner-linux-amd64.tar.gz
if jq -e --arg runner "$runner" '.assets[$runner]' "$dir/release.json" >/dev/null; then files+=("$dir/$runner"); fi
expected='{}'
for file in "${files[@]}"; do
  sum=$(sha "$file")
  expected=$(jq -c --arg name "${file##*/}" --arg sum "$sum" '. + {($name): $sum}' <<< "$expected")
done
jq -e --arg tag "$TAG" --arg version "$VERSION" --arg sha "$SHA" --argjson expected "$expected" '
  .tag == $tag and .channel == "beta" and .version == $version and .sourceSha == $sha and
  .assets == ($expected | del(."release.json", ."release.json.sigstore.json"))' "$dir/release.json" >/dev/null

# A cancellation may leave a private draft. Replace its bytes only for this same source.
id() { gh release view "$TAG" --repo "$repo" --json databaseId --jq .databaseId; }
if ! release=$(id); then
  gh release create "$TAG" --repo "$repo" --draft --prerelease --target "$SHA" \
    --title "Cloud Home $VERSION" --notes "Cloud Home images and installer for $SHA."
  release=$(id)
fi
[[ $release =~ ^[0-9]+$ ]]
api="repos/$repo/releases/$release"
draft() {
  gh api "$api" | jq -e --arg sha "$SHA" --arg tag "$TAG" '
    select(.draft and .prerelease and .tag_name == $tag and .target_commitish == $sha)'
}
# --clobber only replaces names we upload. A previous attempt may have included a Runner.
draft | jq -r --argjson expected "$expected" '
  .assets[] | .name as $name | select($expected | has($name) | not) | .id' |
  while read -r asset; do
    [[ $asset =~ ^[0-9]+$ ]]
    gh api "repos/$repo/releases/assets/$asset" --method DELETE
  done
gh release upload "$TAG" --repo "$repo" --clobber "${files[@]}"
draft | jq -e --argjson expected "$expected" '
  (.assets | map({key:.name,value:.digest}) | from_entries) == ($expected | map_values("sha256:" + .))' >/dev/null
node .github/scripts/home-account.mjs
gh api "$api" --method PATCH -F draft=false -f make_latest=false |
  jq -e --arg sha "$SHA" --arg tag "$TAG" '
    .immutable and .draft == false and .prerelease and .tag_name == $tag and .target_commitish == $sha'
