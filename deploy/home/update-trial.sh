#!/usr/bin/env bash
# shellcheck disable=SC2154
# A changed database has to commit before the live Host can take work. First
# start the candidate on a throwaway copy, while the current Home still serves.
# This copy is never promoted or restored. The switch still takes a fresh dump.

# Under the Home lock. Journal a unique name before creating anything. Remove
# the Host before PostgreSQL. Name both volumes because after a power loss
# Docker can discard a container without removing its anonymous volume.
remove_update_trial() {
  local file="$home_dir/update.trial" trial attempt
  [[ -e $file ]] || return 0
  read -r trial < "$file" && [[ $trial =~ ^opensteer-trial-[a-f0-9]{32}$ ]] || return 1
  # An exiting --rm container can disappear between lookup and removal
  # or still hold its socket. Check again under the same lock.
  for attempt in 1 2 3 4 5; do
    if remove_trial_objects "$trial"; then
      rm -- "$file" && sync "$home_dir"
      return
    fi
    ((attempt == 5)) || sleep 1
  done
  return 1
}

remove_trial_objects() {
  local trial=$1 name id volume
  for name in "$trial-host" "$trial-postgres"; do
    id=$(docker ps -aq --no-trunc --filter "name=^/$name$" --filter "label=org.opensteer.trial=$trial") || return
    [[ -n $id ]] || continue
    [[ $id =~ ^[a-f0-9]{64}$ ]] && docker rm -fv "$id" >/dev/null || return 1
  done
  for name in "$trial-data" "$trial-socket"; do
    volume=$(docker volume ls -q --filter "name=^$name$" --filter "label=org.opensteer.trial=$trial") || return
    [[ -n $volume ]] || continue
    [[ $volume == "$name" ]] && docker volume rm "$volume" >/dev/null || return 1
  done
}

room_for_trial() {
  local root space used free size available need images image_device volume_device image_free
  # Both limits, plus 384 MiB for the live Home.
  if [[ ${OPENSTEER_HOME_STOPPED_TRIAL:-false} != true || ${1:-} == stopped ]]; then
    available=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo) &&
      [[ $available =~ ^[0-9]+$ ]] || return 1
    need=1536
    if [[ ${1:-} == stopped ]]; then need=1152; fi
    if ((available < need)); then
      echo 'Not enough available memory to try the new Home.' >&2
      wait_reason=memory
      return 1
    fi
  fi
  # The trial-data volume shares the live database's disk. On a Cloud Computer
  # volumes is a bind mount from the data disk, separate from Docker's images.
  # The rollback dump is made after removing the trial. room_for_release checks
  # it separately at home_dir before the switch.
  root=$(docker info --format '{{.DockerRootDir}}') && [[ $root == /* ]] &&
    space=$(df -Pm -- "$root/volumes" | awk 'NR == 2 { print $3, $4 }') && read -r used free <<< "$space" &&
    size=$(postgres_tool psql -XAtc 'select pg_database_size(current_database())') &&
    [[ $size =~ ^[0-9]+$ && $used =~ ^[0-9]+$ && $free =~ ^[0-9]+$ ]] ||
    { echo 'Could not check disk space for the temporary database.' >&2; return 1; }
  if [[ ${1:-} == stopped ]]; then
    # Five minutes plus one per GiB, at most fifteen minutes in all.
    trial_seconds=$((300 + 60 * ((size + 1073741823) / 1073741824)))
    if ((trial_seconds > 900)); then trial_seconds=900; fi
  fi
  # The restored database, indexes and WAL coexist with pulled images.
  # Before the pull, $2 says whether those images are already on disk.
  need=$((512 + size / 524288))
  if [[ ${1:-} == before-pull && ${2:-false} != true ]]; then
    images=$(release_image_mib) && [[ $images =~ ^[0-9]+$ ]] &&
      image_device=$(stat -Lc %d -- "$root") && volume_device=$(stat -Lc %d -- "$root/volumes") &&
      [[ $image_device =~ ^[0-9]+$ && $volume_device =~ ^[0-9]+$ ]] ||
      { echo "Could not identify Docker's disks." >&2; return 1; }
    if [[ $image_device == "$volume_device" ]]; then
      need=$((need + images))
    else
      image_free=$(df -Pm -- "$root" | awk 'NR == 2 { print $4 }') && [[ $image_free =~ ^[0-9]+$ ]] ||
        { echo "Could not check disk space for the images." >&2; return 1; }
    fi
  fi
  if ((free < need)); then
    echo "The trial needs about $need MiB free on the database disk. It has $free MiB." >&2
    request_update_space "$((used + need))"
  elif [[ -n ${image_free:-} ]] && ((image_free < images)); then
    echo "Docker's image disk has $image_free MiB free. The images take about $images." >&2
  else
    return 0
  fi
  wait_reason=disk
  return 1
}

trial_key() {
  if [[ ${stopped:-false} == true ]]; then
    # The stopped container still has its data mount. Stream this one file
    # directly to the same tmpfs as in the live trial.
    local container
    container=$(host_container) || return 1
    docker cp "$container:/var/lib/opensteer/keys/credential-v1.key" - |
      tar -xOf - credential-v1.key | head -c 45
  else
    compose exec -T host sh -ec '
      ulimit -c 0
      key=/var/lib/opensteer/keys/credential-v1.key
      test -f "$key" && test ! -L "$key" && head -c 45 "$key"
    '
  fi
}

# Only the credential key is needed from the old Host. Pipe it into tmpfs. Nothing
# goes into an argument, an environment variable, a Docker log or a core file.
# Identity and origin come from the restored database. All other keys are new.
trial_host() {
  local identity origin secret setup part command=() pid until status=0
  identity=$(docker exec "$db" psql -XAtU opensteer -c "select json_build_object('schemaVersion',1,'hostInstanceId',active_host_instance_id) from deployments") &&
    origin=$(docker exec "$db" psql -XAtU opensteer -c 'select canonical_origin from deployments') &&
    [[ -n $identity && -n $origin ]] && secret=$(random_secret) && setup=$(random_secret) || return 1
  # Preserve both entrypoint and command, including a changed CMD.
  while IFS= read -r -d '' part; do command+=("$part"); done < <(
    docker image inspect "$image" | jq -j '.[0].Config | (.Entrypoint + .Cmd)[] | ., "\u0000"'
  )
  ((${#command[@]})) || return 1
  # The attached client must not keep the update lock after an interruption.
  # shellcheck disable=SC2016
  trial_key 9>&- | docker run -i "${flags[@]}" --name "$host" --read-only --user 10001:10001 \
    --memory 768m --memory-swap 768m --mount "type=volume,src=$trial-socket,dst=/var/run/postgresql,readonly,volume-nocopy" \
    --tmpfs /tmp:nosuid,nodev,noexec,size=64m --tmpfs /workspaces:nosuid,nodev,noexec,size=64m,uid=10001,gid=10001 \
    --tmpfs /var/lib/opensteer:nosuid,nodev,noexec,size=64m,uid=10001,gid=10001,mode=0700 \
    -e OPENSTEER_MODE=production -e OPENSTEER_DEPLOYMENT_KIND=personal -e OPENSTEER_SIGNUP_POLICY=closed \
    -e OPENSTEER_BIND_ADDRESS=127.0.0.1 -e OPENSTEER_PORT=4310 -e OPENSTEER_CANONICAL_ORIGIN="$origin" \
    -e OPENSTEER_AUTH_SECRET="$secret" -e OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST="$setup" \
    -e OPENSTEER_HOSTING_ENVIRONMENT_ID="env_$(cat /proc/sys/kernel/random/uuid)" \
    -e OPENSTEER_DATABASE_URL='postgresql://opensteer@localhost/opensteer?host=%2Fvar%2Frun%2Fpostgresql' \
    -e OPENSTEER_HOST_DATA_DIR=/var/lib/opensteer -e OPENSTEER_AGENT_HOME=/workspaces \
    -e OPENSTEER_HOST_PRIVATE_KEY_PATH=/var/lib/opensteer/keys/host-private.pem \
    -e OPENSTEER_HOST_PUBLIC_KEY_PATH=/var/lib/opensteer/keys/host-public.pem \
    --entrypoint /bin/sh "$image" -c '
      umask 077
      data=/var/lib/opensteer
      mkdir "$data/keys" && cat > "$data/keys/credential-v1.key" &&
        test "$(wc -c < "$data/keys/credential-v1.key")" -eq 44 &&
        printf "%s\n" "$1" > "$data/host-instance.json" || exit 126
      shift
      exec "$@"
    ' trial "$identity" "${command[@]}" >/dev/null 2>&1 9>&- &
  pid=$!
  until=$((SECONDS + 240))
  if [[ ${stopped:-false} == true ]]; then until=$deadline; fi
  while ((SECONDS < until)); do
    trial_can_continue || return 1
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" || status=$?
      # Only a Host that exited by itself on a healthy machine is evidence
      # against the release. A slow trial, failed create, kill or OOM is local.
      ((status < 125)) && docker exec "$db" sh -ec '
        grep -qx "oom_kill 0" /sys/fs/cgroup/memory.events && pg_isready -U opensteer
      ' >/dev/null &&
        update_machine_healthy && trial_can_continue || return 1
      return 78
    fi
    if timeout 5 docker exec "$host" bash -c '
      exec 3<>/dev/tcp/127.0.0.1/4310 && printf "GET /healthz HTTP/1.0\r\nHost: 127.0.0.1:4310\r\nConnection: close\r\n\r\n" >&3 &&
        IFS= read -r line <&3 && [[ $line == "HTTP/1."?" 200 "* ]]
    ' >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  wait_reason=timeout
  echo 'The trial Host did not start in time.' >&2
  return 1
}

# Maintenance waits for the same lock. Give it back promptly if the live
# Home needs repair, and bound the whole try, including a stalled restore.
trial_can_continue() {
  if ((SECONDS >= deadline)); then
    wait_reason=timeout
    echo "The database trial exceeded ${trial_seconds:-600} seconds." >&2
    return 1
  fi
  [[ ${stopped:-false} == true ]] || pod_healthy "$(pod_snapshot)"
}

run_update_trial() {
  local trial=$1 db="$1-postgres" host="$1-host" image=$2 postgres=$3 until copy deadline=$((SECONDS + ${trial_seconds:-600}))
  # Never give either container a network. The copy has the live Home's
  # identity and credentials and could otherwise act on its behalf.
  local flags=(--rm --pull never --network none --cap-drop ALL --security-opt no-new-privileges
    --log-driver none --ulimit core=0:0 --cpus 1 --cpu-shares 128 --oom-score-adj 1000 --label "org.opensteer.trial=$1")
  docker volume create --label "org.opensteer.trial=$trial" --opt type=tmpfs --opt device=tmpfs \
    --opt o=size=1m,uid=70,gid=70,mode=0755,nosuid,nodev,noexec "$trial-socket" >/dev/null &&
    [[ $(docker volume inspect -f '{{index .Labels "org.opensteer.trial"}}' "$trial-socket") == "$trial" ]] || return 1
  docker volume create --label "org.opensteer.trial=$trial" "$trial-data" >/dev/null &&
    [[ $(docker volume inspect -f '{{index .Labels "org.opensteer.trial"}}' "$trial-data") == "$trial" ]] || return 1
  docker run -d "${flags[@]}" --name "$db" --user 70:70 --memory 384m --memory-swap 384m \
    --mount "type=volume,src=$trial-data,dst=/var/lib/postgresql" \
    --mount "type=volume,src=$trial-socket,dst=/var/run/postgresql,volume-nocopy" \
    -e POSTGRES_USER=opensteer -e POSTGRES_HOST_AUTH_METHOD=trust "$postgres" \
    postgres -c listen_addresses= -c shared_buffers=32MB -c max_connections=24 -c jit=off \
    -c maintenance_work_mem=16MB -c max_parallel_maintenance_workers=0 -c wal_level=minimal -c max_wal_senders=0 \
    -c fsync=off -c full_page_writes=off >/dev/null || return 1
  until=$((SECONDS + 60))
  until docker exec "$db" sh -ec 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U opensteer' >/dev/null 2>&1; do
    ((SECONDS < until)) && trial_can_continue || return 1
    sleep 1
  done
  # On early return, removing PostgreSQL closes the pipe. Neither client
  # may hold our lock while Docker is still closing the stream.
  (
    set -o pipefail
    postgres_tool pg_dump --format=custom --compress=zstd:1 --lock-wait-timeout=2s |
      docker exec -i "$db" pg_restore -U opensteer -d opensteer --no-owner --exit-on-error >/dev/null 2>&1
  ) 9>&- &
  copy=$!
  while kill -0 "$copy" 2>/dev/null; do
    trial_can_continue || return 1
    sleep 2
  done
  wait "$copy" && trial_can_continue || return 1
  trial_host
}

# A failed or interrupted copy is expensive. Check the feed every minute as
# usual, but give this exact build an hour before spending that time again.
trial_paused() {
  local stamp build reason sent now
  # Let the candidate retry a missing acknowledgement before pulling any
  # images. Its own pause still rules out a second copy.
  [[ -s $home_dir/update.trial.wait ]] &&
    read -r stamp build _ reason sent < "$home_dir/update.trial.wait" &&
    [[ ${2:-} != before-fetch || $reason != timeout || $sent != 0 ]] &&
    [[ $build == "$1" && $stamp =~ ^[1-9][0-9]{0,10}$ ]] &&
    now=$(date +%s) && ((now >= stamp && now - stamp < 3600))
}

trial_now() {
  jq -ner --arg now "${offered_at:-}" 'if $now == "" then now|floor else $now|fromdateiso8601 end'
}

# Keep all attempted builds until a switch commits. A held release can put
# an earlier build back on offer. Only the most recent stop sets the day.
remember_trial_stop() {
  local file="$home_dir/update.trial.stop" now
  now=$(trial_now) &&
    { printf '%s %s\n' "$now" "$1" && { [[ ! -s $file ]] || cat "$file"; }; } > "$file.new" &&
    publish_file "$file.new" "$file"
}

# Only an installed updater which can journal the stop may take this route.
# Keep waiting for disk growth. Stopping writers cannot make the disk larger.
trial_needs_stop() {
  local build since reason age last now
  [[ -s $home_dir/update.trial.wait ]] &&
    read -r _ build since reason _ < "$home_dir/update.trial.wait" &&
    [[ $build == "$1" && ( $reason == memory || $reason == timeout ) ]] || return 1
  if [[ ${retry_failed:-false} == true ]]; then
    [[ $reason == timeout || ${2:-} == refused ]]
    return
  fi
  now=$(trial_now) &&
    age=$(jq -ner --arg start "$since" --argjson now "$now" '$now - ($start|fromdateiso8601) | floor') &&
    ((age >= 86400)) || return 1
  # An unsuccessful stop must not take the Home down every hour or every
  # time another build arrives. A live trial is still welcome.
  if [[ -s $home_dir/update.trial.stop ]]; then
    read -r last _ < "$home_dir/update.trial.stop" && [[ $last =~ ^[1-9][0-9]{0,10}$ ]] &&
      ((now - last >= 86400)) &&
      awk -v id="$1" '$2 == id {exit 1}' "$home_dir/update.trial.stop" || return 1
  fi
  ((age >= 172800)) || [[ $(postgres_tool psql -XAtc \
    "select (exists(select 1 from runs where status in ('queued','starting','running','waiting'))
      or exists(select 1 from auth_sessions where last_seen_at > now() - interval '30 minutes'
        and expires_at > now() and absolute_expires_at > now()))::int") == 0 ]]
}

# The ordinary status has a strict schema even on older Homes. Put the reason
# only in the compact report. Preserve the first minute across changes of reason.
report_trial_wait() {
  local pause=$1 previous from version now report
  previous=$(current_release) && from=$(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$previous/images.env") && version=$(cat "$to/version") &&
    now=$(date +%s) || return 1
  if [[ -z $since ]]; then since=${offered_at:-${OPENSTEER_HOME_OFFERED_AT:-$(date -u +'%Y-%m-%dT%H:%M:00Z')}}; fi
  record_update_result waiting "$from" "$version" "$since"
  if [[ $prior_reason != "$wait_reason" || ! $sent =~ ^[0-9]{1,11}$ ]] || ((now < sent || now - sent >= 3600)); then
    if report=$(jq -ec --arg reason "$wait_reason" 'select(.result=="waiting") | {lastUpdate: ., trialWait: $reason}' "$home_dir/last-update.json") &&
      ask_account health /dev/null "$report"; then
      sent=$now
    else
      sent=0
      echo 'The Account did not acknowledge the update wait.' >&2
    fi
  fi
  printf '%s %s %s %s %s\n' "$pause" "$build" "$since" "$wait_reason" "$sent" > "$waitfile.new" &&
    publish_file "$waitfile.new" "$waitfile"
}

# The candidate's own preparation also runs when the installed updater is older.
# An already stopped Home can still take a repaired release by the offline route.
try_migration() (
  local to=$release_dir trial state image postgres status=0 build remembered waitfile="$home_dir/update.trial.wait"
  local stopped=false trial_seconds=600 wait_reason='' since='' prior_reason='' sent='' stamp=''
  if [[ ${1:-} == stopped ]]; then stopped=true; fi
  ulimit -c 0 || exit 75
  remove_update_trial || exit 75
  # An older updater can forget the images after a refusal. Once we know
  # this build needs a trial, check for room before fetching them again.
  if [[ ${1:-} == before-pull && ! -s $waitfile ]]; then return 0; fi
  state=$(pod_state) || exit 75
  if [[ $state == down ]]; then
    $stopped && exit 75
    echo 'The Home is stopped. The update will check its database offline.'
    return 0
  fi
  if ! $stopped && [[ ${1:-} != before-pull ]] && same_migrations "$to"; then
    rm -f -- "$waitfile" || exit 75
    return 0
  fi
  build=$(release_identity "$(release_named "$to")" "$(cat "$to/recipe.sha256")") || exit 75
  if [[ ! -s $waitfile ]] || ! read -r stamp remembered since prior_reason sent < "$waitfile" || [[ $remembered != "$build" ]]; then
    if [[ ${1:-} == before-pull ]]; then return 0; fi
    sent=0
  fi
  if ! $stopped && [[ ${OPENSTEER_HOME_STOPPED_TRIAL:-false} != true && ${OPENSTEER_HOME_RETRY:-false} != true ]] && trial_paused "$build"; then
    echo 'Waiting before trying this database copy again.' >&2
    if [[ $prior_reason == timeout ]]; then
      wait_reason=timeout
      report_trial_wait "$stamp" && exit 77
    fi
    exit 75
  fi
  if ! room_for_trial "$@"; then
    if ! $stopped && [[ -n $wait_reason ]]; then report_trial_wait 0 && exit 77; fi
    printf '0 %s%s\n' "$build" "${since:+ $since $prior_reason $sent}" > "$waitfile.new" && publish_file "$waitfile.new" "$waitfile" || :
    exit 75
  fi
  if [[ ${1:-} == before-pull || ( ${OPENSTEER_HOME_STOPPED_TRIAL:-false} == true && $stopped == false ) ]]; then return 0; fi
  image=$(sed -n 's/^OPENSTEER_HOME_HOST_IMAGE=//p' "$to/images.env") && [[ -n $image ]] &&
    postgres=$(compose config --format json | jq -er '.services.postgres.image') &&
    trial="opensteer-trial-$(openssl rand -hex 16)" && printf '%s\n' "$trial" > "$home_dir/update.trial.new" &&
    publish_file "$home_dir/update.trial.new" "$home_dir/update.trial" || exit 75
  echo 'Checking the new Home on a temporary copy of this database.'
  trap 'remove_update_trial || exit 75' EXIT
  trap 'exit 75' INT TERM HUP
  stamp=$(date +%s) || exit 75
  printf '%s %s%s\n' "$stamp" "$build" "${since:+ $since $prior_reason $sent}" > "$waitfile.new" && publish_file "$waitfile.new" "$waitfile" || exit 75
  run_update_trial "$trial" "$image" "$postgres" || status=$?
  remove_update_trial || exit 75
  trap - EXIT INT TERM HUP
  if ! $stopped && [[ $wait_reason == timeout ]]; then report_trial_wait "$stamp" && exit 77; fi
  if ((status == 0 || status == 78)); then rm -f -- "$waitfile" || exit 75; fi
  if $stopped && ((status != 0)); then
    echo 'The trial failed while the Home was stopped. Returning to the previous Home.' >&2
    if ((status == 78)); then exit 78; fi
    exit 75
  fi
  case $status in
    0) return 0 ;;
    78) echo 'The new Host failed on a copy of this database. The running Home was left alone.' >&2; exit 78 ;;
    *) echo 'The database trial could not finish. The running Home was left alone.' >&2; exit 75 ;;
  esac
)

# Updaters that predate the check journal cannot remember an unsuccessful
# preparation or report its cause. Do it here for the first such transition.
prepare_migration() {
  local status=0 cause=local previous
  try_migration "$@" || status=$?
  ((status)) || return 0
  if ((status == 77)); then return 77; fi
  if [[ ! -e "$home_dir/update.recorded" ]]; then
    previous=$(current_release) || return 1
    if ((status == 78)); then
      cause=release
      remember_failed "$release_dir" release
    fi
    record_update_result failed "$(sed -n 's/^OPENSTEER_HOME_VERSION=//p' "$previous/images.env")" \
      "$(cat "$release_dir/version")" "" "$cause"
  fi
  return "$status"
}
