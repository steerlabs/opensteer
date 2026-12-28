#!/usr/bin/env bash
# Run on a disposable Linux builder, before signing. No Account access or registry login.
set -euo pipefail
usage='Usage: bash .github/scripts/home-guard.sh /absolute/home-images'
case ${1:-} in --help|-h) echo "$usage"; exit ;; esac

# Keep errexit inside a separate process. Even an interrupted trial cannot leave a green result.
if [[ ${1:-} != --trial ]]; then
  [[ $# == 1 && $1 == /* ]] || { echo "$usage" >&2; exit 2; }
  list=$1/home/home.json
  work=$(mktemp -d)
  trap 'sudo -n rm -rf -- "$work"' EXIT
  jq 'del(.guard)' "$list" > "$list.new"
  mv "$list.new" "$list"
  echo setup > "$work/step"
  status=0
  sudo -n timeout --kill-after=10 150 bash "$0" --trial "$1" "$work" || status=$?
  verdict=$(cat "$work/step")
  # A builder failure must leave the version available for a retry.
  if ((status == 124 || status == 137)); then
    echo "::error::Home trial timeout during $verdict (${SECONDS}s)." >&2
    exit 1
  fi
  if ((status == 0)) && [[ -f $work/passed ]]; then verdict=passed; fi
  case $verdict in
    images|setup) echo "::error::Home trial failed during $verdict." >&2; exit 1 ;;
  esac
  jq --arg guard "$verdict" '.guard = $guard' "$list" > "$list.new"
  mv "$list.new" "$list"
  echo "Home trial: $verdict (${SECONDS}s)"
  exit 0
fi

dir=$2
work=$3
list=$dir/home/home.json
installer=$dir/home/opensteer-home.sh
step() { echo "$1" > "$work/step"; }
step images
[[ $(sha256sum "$installer" | cut -d' ' -f1) == "$(jq -er .installerSha256 "$list")" ]]
version=$(jq -er .version "$list")
for name in host gateway channel-runtime; do
  archive="oci-archive:$dir/images/$name.tar"
  digest=$(skopeo inspect --format '{{.Digest}}' "$archive")
  image="ghcr.io/steerlabs/opensteer-home-$name:$version"
  [[ $(jq -er --arg name "$name" '.images[$name]' "$list") == "$image@$digest" ]]
  # A classic Docker store needs a Docker archive. With containerd the OCI archive
  # loads directly and the image id is the manifest digest instead of the config.
  if ! docker load -i "$dir/images/$name.tar"; then
    skopeo copy "$archive" "docker-archive:$work/local.tar:$image"
    docker load -i "$work/local.tar"
    rm "$work/local.tar"
  fi
  config=$(skopeo inspect --raw "$archive" | jq -er .config.digest)
  id=$(docker image inspect --format '{{.Id}}' "$image")
  [[ $id == "$config" || $id == "$digest" ]]
done

step setup
# Prepare just the packaged recipe with the local archives. The markers select the same
# services and limits as a managed Home with a separate Linux computer.
export OPENSTEER_HOME_DIR="$work/home" OPENSTEER_HOME_BIND_IP=127.0.0.1
export COMPOSE_PROJECT_NAME="home-trial-$$" OPENSTEER_HOME_HTTP_PORT=18080 OPENSTEER_HOME_HTTPS_PORT=18443
install -d -m 0700 "$OPENSTEER_HOME_DIR"
touch "$OPENSTEER_HOME_DIR"/{managed,personal-linux,local-images}
jq '{version,images:(.images | map_values(split("@")[0]))}' "$list" > "$work/local.json"
bash "$installer" --local --prepare --manifest "$work/local.json" trial.invalid >/dev/null
# shellcheck source=deploy/home/common.sh
source "$OPENSTEER_HOME_DIR/current/common.sh"
# shellcheck source=deploy/home/backup.sh
source "$release_dir/backup.sh"
trap 'compose down --volumes --remove-orphans' EXIT
[[ $(cat "$release_dir/version") == "$version" ]]
run_release "$release_dir" release-prepare
cat >> "$home_dir/config.env" <<'CONFIG'
OPENSTEER_HOME_LOCAL_PASSWORD_ENABLED='false'
OPENSTEER_HOME_MANAGED_ID='cc_00000000-0000-4000-8000-000000000001'
OPENSTEER_HOME_MANAGED_GENERATION='1'
OPENSTEER_HOME_ACCOUNT_ORIGIN='https://account.invalid'
OPENSTEER_HOME_PORTAL_ORIGIN='https://portal.invalid'
OPENSTEER_HOME_OIDC_CLIENT_ID='occ_00000000-0000-4000-8000-000000000001'
CONFIG
printf 'ocs_%s\n' "$(openssl rand -hex 22 | cut -c1-43)" | save_secret "$home_dir/secrets/oidc_client_secret"
compose up -d --wait --pull never postgres
query() { postgres_tool psql -XAtq -v ON_ERROR_STOP=1 "$@"; }
cat packages/database/src/fixtures/released-home-0.1.808.sql .github/scripts/home-guard.sql | query >/dev/null
# The installation's private identity belongs beside the database, never inside a dump.
query -c "select json_build_object('hostInstanceId',active_host_instance_id,'schemaVersion',1) from deployments" |
  compose_adopt=true compose run --rm -T --no-deps host sh -ec 'umask 077; cat > "$OPENSTEER_HOST_DATA_DIR/host-instance.json"'
work_rows() {
  query -c "select t.id,t.title,m.id,m.sequence,m.content from threads t join messages m on m.thread_id=t.id
    where t.title='Old task' order by m.sequence"
}
work_rows > "$work/before"
[[ $(wc -l < "$work/before") == 100 ]]
step migration
snapshot_for_update "$release_dir"
OPENSTEER_HOME_UPDATING=1 run_release "$release_dir" release-gate
[[ -f $release_dir/database.undo ]]
[[ $(query -c 'select max(name) from kysely_migration') == "$(jq -er .restore.database "$list")" ]]
step startup
own_home active
pod_healthy "$(pod_snapshot)"
step data
work_rows > "$work/after"
cmp "$work/before" "$work/after"
step gateway
[[ $(claimed_state) == complete ]]
deployment=$(query -c 'select id from deployments')
[[ -n $deployment ]]
compose exec -T gateway cat /data/caddy/pki/authorities/local/root.crt > "$work/root.crt"
curl --noproxy '*' --cacert "$work/root.crt" -fSs --max-time 5 --resolve trial.invalid:18443:127.0.0.1 \
  -H 'Host: trial.invalid' https://trial.invalid:18443/.well-known/opensteer |
  jq -e --arg id "$deployment" '.authority.document.deploymentId == $id' >/dev/null
step data
scheduled() {
  query -c "select count(*) from triggers t join trigger_occurrences o on o.trigger_id=t.id
    where t.idempotency_key='trial' and t.next_fire_at > now()"
}
for _ in {1..10}; do
  count=$(scheduled)
  [[ $count != 0 ]] && break
  sleep 1
done
[[ $count == 1 ]]
touch "$work/passed"
