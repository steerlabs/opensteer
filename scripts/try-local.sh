#!/usr/bin/env bash
# For the operator of a self-built Linux Home only. Install a reviewed copy outside
# the branch. Never grant a Runner sudo or access to the Home's Docker daemon.
set -euo pipefail
umask 077
usage='Usage: sudo opensteer-try-local [back] sha256:IMAGE_ID'
if [[ ${1:-} == --help ]]; then echo "$usage"; exit; fi
back=false
if [[ ${1:-} == back ]]; then back=true; shift; fi
[[ $# == 1 && $1 =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "$usage" >&2; exit 2; }
image=$1
export OPENSTEER_HOME_DIR=/etc/opensteer-home
cd "$OPENSTEER_HOME_DIR"
[[ $EUID == 0 && $(stat -c '%u:%a' .) == 0:700 ]] || exit 1
# Lock before resolving current. Use only the installed updater, never the branch recipe.
exec 9>operation.lock
flock -x 9
[[ -f local-images && ! -e managed ]] || { echo 'Only self-hosted --local-images installations can try a local image.' >&2; exit 1; }
for state in superseded restore.pending backup.resume update.pending; do
  [[ ! -e $state ]] || { echo "Home state: $state. Cannot switch." >&2; exit 1; }
done
# shellcheck disable=SC1091
source current/common.sh
# shellcheck disable=SC1091
source current/backup.sh
# shellcheck disable=SC1091
source current/update.sh
# shellcheck disable=SC1091
source current/machine-status.sh
[[ $(main_state) == active && $(pod_state) == running ]] || fail 'Start the Home first.'
current=$(current_release)
named=$(release_named "$current")
if $back; then
  grep -qxF "OPENSTEER_HOME_HOST_IMAGE=$image" "$named" || fail 'That trial is not current.'
  same_migrations "$OPENSTEER_HOME_DIR/previous" || fail 'The previous release needs another database. Cannot go back.'
  rollback_home || exit $?
  exit
fi
if grep -q '^OPENSTEER_HOME_HOST_IMAGE=sha256:' "$named"; then fail 'Go back before another trial.'; fi
[[ $(docker image inspect --format '{{.Id}}' "$image") == "$image" ]] || fail 'Load the exact image first.'
work=$(mktemp -d "$OPENSTEER_HOME_DIR/try.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
sed "s/^OPENSTEER_HOME_HOST_IMAGE=.*/OPENSTEER_HOME_HOST_IMAGE=$image/" "$current/images.env" > "$work/images.env"
if ! same_migrations "$current" || ! same_migrations "$work"; then
  fail 'Database changes belong on a copy.'
fi
jq -Rn 'reduce inputs as $line ({};
  ($line | split("=")) as [$name,$value] |
  if $name == "OPENSTEER_HOME_VERSION" then .version = $value
  else .images[($name | ltrimstr("OPENSTEER_HOME_") | rtrimstr("_IMAGE") | ascii_downcase | gsub("_";"-"))] = $value end)' \
  < "$work/images.env" > "$work/release.json"
update_home update "$work/release.json" || exit $?
grep -qxF "OPENSTEER_HOME_HOST_IMAGE=$image" "$(release_named "$(current_release)")" || fail 'The trial did not become current.'
echo "To return: sudo opensteer-try-local back $image"
