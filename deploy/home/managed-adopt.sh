#!/usr/bin/env bash
# Thin Docker/Compose operations wrapper invoked by managed-adopt.py.
# All adoption decisions and state transitions live in managed-adopt.py; this
# script only executes container, database, and Host probes under Compose.
set -euo pipefail
umask 077

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
# shellcheck source=deploy/home/common.sh
source "$source_dir/common.sh"
# shellcheck source=deploy/home/backup.sh
source "$source_dir/backup.sh"

action=${1:-}
shift || true

# What a move brings of this Home's own files before its archive. No part of the Home's volumes: an
# attempt that fails drops those, never what arrived.
arrived_dir="$home_dir/boot/arrived"
receiver="opensteer-home-receive"
# Opensteer's own tables, which a moved database's rows go into. They are made while the files still
# travel, so nobody waits for them. A folder for each Host image: another version has other tables.
preparer="opensteer-home-prepare"
tables_dir="$home_dir/boot/tables"

# Whoever reads the archive's database has a container of its own, with this folder read-only and
# nothing else of the Home.
# A volume, since a large database lies in it: on the disk the Home's own volumes are on.
reader="opensteer-home-read-dump"
reading_volume="opensteer-home-reading"
reading_dir=''

host_image() {
  local image
  image=$(sed -n 's/^OPENSTEER_HOME_HOST_IMAGE=//p' "$release_dir/images.env" 2>/dev/null) &&
    [[ -n $image ]] && printf '%s\n' "$image"
}

stop_reader() {
  docker rm -f "$reader" >/dev/null 2>&1 || true
  docker volume rm -f "$reading_volume" >/dev/null 2>&1 || true
}

start_reader() {
  local image
  image=$(host_image) || return
  stop_reader
  docker volume create "$reading_volume" >/dev/null || return
  reading_dir=$(docker volume inspect -f '{{.Mountpoint}}' "$reading_volume") && [[ $reading_dir == /?* ]] || return
  install -d -o 10001 -g 10001 -m 0700 "$reading_dir" || return
  # Nothing of this shell's environment goes along: docker run passes on none that isn't named.
  docker run -d --rm --pull never --name "$reader" --network none --read-only --user 10001:10001 \
    --cap-drop ALL --security-opt no-new-privileges --log-driver none --ulimit core=0:0 \
    --memory 512m --memory-swap 512m --pids-limit 64 --cpus 2 --oom-score-adj 500 \
    --tmpfs /tmp:nosuid,nodev,noexec,size=80m \
    -v "$reading_volume:/run/reading:ro" --entrypoint /usr/local/bin/node "$image" \
    dist/deployment-transfer.js read-dump --from /run/reading >/dev/null
}

tables_of_image() {
  local image
  image=$(host_image) || return
  printf '%s/%s\n' "$tables_dir" "$(printf %s "$image" | sha256sum | cut -c1-32)"
}

prepare_tables() {
  local tables
  tables=$(tables_of_image) || return
  [[ ! -s $tables/own-tables.json ]] || return 0
  rm -rf -- "$tables_dir"
  install -d -o 10001 -g 10001 -m 0700 "$tables_dir" "$tables"
  write_caddyfile
  compose up -d --wait --wait-timeout 240 --pull never postgres
  compose_adopt=true compose run --rm -T --no-deps --name "$preparer" -v "$tables:/run/adopt/tables" \
    host node dist/deployment-transfer.js prepare --into /run/adopt/tables </dev/null
}

case "$action" in
  adopt)
    [[ $# == 5 ]] || fail "Usage: managed-adopt.sh adopt ARCHIVE DATA_KEY_FILE TOKEN_FILE TRANSFER_ID FROM_EPOCH"
    archive_path=$1
    data_key_file=$2
    token_file=$3
    transfer_id=$4
    from_epoch=$5
    [[ -f $archive_path && ! -L $archive_path ]] || fail "Missing archive file."
    [[ -f $data_key_file && ! -L $data_key_file ]] || fail "Missing data key file."
    [[ -f $token_file && ! -L $token_file ]] || fail "Missing completion token file."
    [[ $from_epoch =~ ^[1-9][0-9]{0,8}$ ]] || fail "Invalid from-epoch."

    # Copies of the two secrets owned by uid 10001 (the Host container user), mode 0600, so the
    # tool can read them without loosening the root-owned originals. They live in one fixed
    # private folder beside the originals, which the controller also removes on resume, after
    # every adopt and on completion: a power loss that skips this trap leaves no other copy.
    stage="$(dirname -- "$data_key_file")/run"
    rm -rf -- "$stage"
    trap 'rm -rf -- "$stage"; stop_reader' EXIT
    install -d -m 0700 "$stage"
    install -o 10001 -g 10001 -m 0600 "$data_key_file" "$stage/data.key"
    install -o 10001 -g 10001 -m 0600 "$token_file" "$stage/completion.token"

    write_caddyfile
    install -d -o 10001 -g 10001 -m 0700 "$arrived_dir"
    compose up -d --wait --wait-timeout 240 --pull never postgres
    start_reader || fail "Could not start the reader of the archive's database."
    status=0
    # What `receive` made ready. Without it the tool makes them itself, which takes some seconds.
    tables=$(tables_of_image) || tables=''
    [[ -s $tables/own-tables.json ]] || tables=''
    # The sealed archive goes to the Host's own adopt tool, which places nothing until the whole
    # archive has authenticated under the data key the source sealed it with. It runs with no
    # network (compose.adopt.yaml): PostgreSQL is its socket volume, the archive its stdin.
    compose_adopt=true compose run --rm -T --no-deps \
      -v "$stage/data.key:/run/adopt/data.key:ro" \
      -v "$stage/completion.token:/run/adopt/completion.token:ro" \
      -v "$arrived_dir:/run/adopt/arrived:ro" \
      -v "$reading_dir:/run/adopt/reading" \
      ${tables:+-v "$tables:/run/adopt/tables:ro"} \
      host node dist/deployment-transfer.js adopt \
        --input - \
        --arrived /run/adopt/arrived \
        --reading /run/adopt/reading \
        ${tables:+--tables /run/adopt/tables} \
        --data-key-file /run/adopt/data.key \
        --transfer-id "$transfer_id" \
        --completion-token-file /run/adopt/completion.token \
        --from-epoch "$from_epoch" \
      < "$archive_path" || status=$?
    exit "$status"
    ;;

  receive)
    # The offer of the files, with their key, on standard input. Runs until everything of the
    # source is here, which is after its agents stopped.
    [[ $# == 0 ]] || fail "Usage: managed-adopt.sh receive < OFFER"
    docker rm -f "$receiver" >/dev/null 2>&1 || true
    docker rm -f "$preparer" >/dev/null 2>&1 || true
    install -d -o 10001 -g 10001 -m 0700 "$arrived_dir"
    exec 3<&0
    # Beside the files, and none of its failures is one of theirs.
    prepare_tables 3<&- </dev/null >/dev/null &
    preparing=$!
    status=0
    compose run --rm -T --no-deps --name "$receiver" -v "$arrived_dir:/arrived" \
      host node dist/deployment-transfer.js receive --into /arrived <&3 || status=$?
    wait "$preparing" || echo 'The tables are made with the archive.' >&2
    exit "$status"
    ;;

  receive-stop)
    [[ $# == 0 ]] || fail "Usage: managed-adopt.sh receive-stop"
    docker rm -f "$receiver" >/dev/null 2>&1 || true
    # Soon done, and what comes next wants it done: only one that hangs is ended.
    timeout 30 docker wait "$preparer" >/dev/null 2>&1 || true
    docker rm -f "$preparer" >/dev/null 2>&1 || true
    ;;

  start)
    [[ $# == 0 ]] || fail "Usage: managed-adopt.sh start"
    snapshot=$(pod_snapshot 2>/dev/null) || snapshot=''
    if [[ -n $snapshot ]] && pod_healthy "$snapshot"; then
      exit 0
    fi
    start_pod
    ;;

  host-status)
    [[ $# == 1 ]] || fail "Usage: managed-adopt.sh host-status EXPECTED_DEPLOYMENT_ID"
    expected_deployment_id=$1
    snapshot=$(pod_snapshot 2>/dev/null) || snapshot=''
    if [[ -z $snapshot ]] || ! snapshot_host_pid "$snapshot" >/dev/null 2>&1; then
      echo down
      exit 0
    fi
    health=$(host_healthz 2>/dev/null) || { echo down; exit 0; }
    if jq -e '.superseded == true' <<< "$health" >/dev/null 2>&1; then
      echo superseded
      exit 0
    fi
    if ! jq -e '.ok == true' <<< "$health" >/dev/null 2>&1; then
      echo waiting
      exit 0
    fi
    standing=$(postgres_tool psql -tAc "
      select case
        when superseded_epoch is not null then 'superseded'
        when pending_completion_transfer_id is not null then 'waiting'
        when lease_until is not null and lease_until > now() then 'ok'
        else 'waiting'
      end
      from main_computer
      where singleton_key = 'primary'
    " 2>/dev/null | tr -d '[:space:]') || standing='waiting'
    case "$standing" in
      superseded)
        echo superseded
        ;;
      ok)
        # Confirm the live Host serves the expected Deployment and the pod is healthy.
        discovery=$(local_discovery 2>/dev/null) || { echo waiting; exit 0; }
        actual=$(jq -r '.deploymentId // empty' <<< "$discovery" 2>/dev/null) || actual=''
        if [[ $actual == "$expected_deployment_id" ]] && pod_healthy "$snapshot"; then
          echo ok
        else
          echo waiting
        fi
        ;;
      *)
        echo waiting
        ;;
    esac
    ;;

  restored)
    [[ $# == 2 ]] || fail "Usage: managed-adopt.sh restored EPOCH CREDENTIAL_FILE"
    epoch=$1
    credential_file=$2
    [[ $epoch =~ ^[1-9][0-9]{0,8}$ ]] || fail "Invalid epoch."
    [[ -s $credential_file && ! -L $credential_file ]] || fail "Missing Host credential file."
    [[ -z $(compose ps -q host) ]] || fail "Stop this Home before it is readied after a restore."
    # A copy only the Host container's user can read, as `adopt` makes of its secrets.
    stage="$(dirname -- "$credential_file")/run"
    rm -rf -- "$stage"
    trap 'rm -rf -- "$stage"' EXIT
    install -d -m 0700 "$stage"
    install -o 10001 -g 10001 -m 0600 "$credential_file" "$stage/host.credential"
    compose up -d --wait --wait-timeout 240 --pull never postgres
    # The same handoff the repair service read. Older copies do not name the snapshot time.
    handoff="$home_dir/boot/restore-lease.json"
    restored_args=(--epoch "$epoch" --host-credential-file /run/adopt/host.credential)
    if [[ -f $handoff && ! -L $handoff ]]; then
      copied=$(jq -r --argjson epoch "$epoch" 'select(.epoch == $epoch) | .snapshotCreatedAt // empty' "$handoff")
      [[ -z $copied ]] || restored_args+=(--snapshot-created-at "$copied")
    fi
    # No network: this Home reaches nobody until it holds the fence that sets it apart from the
    # machine its disk came from. It may start only once this has succeeded.
    # Nor does it read anything: the rest of a script that calls this from its own stdin stays there.
    compose_adopt=true compose run --rm -T --no-deps \
      -v "$stage/host.credential:/run/adopt/host.credential:ro" \
      host node dist/deployment-transfer.js restored "${restored_args[@]}" </dev/null
    ;;

  reset-attempt)
    [[ $# == 0 ]] || fail "Usage: managed-adopt.sh reset-attempt"
    # Dropping every volume is safe here, unlike on a Mac: a Cloud Computer's volumes are its own,
    # made fresh for this adoption, and nothing of the person's reaches them before the adopted
    # Host completes the move (no one has a shell here, and that Host starts no work until then).
    stop_reader
    # --remove-orphans takes the adopt tool's one-off container too: one a power loss left
    # behind would keep its volumes in use, and `down` would leave them (and still succeed).
    compose down --volumes --remove-orphans
    ;;

  *)
    fail "Usage: managed-adopt.sh {receive|receive-stop|adopt|start|host-status|restored|reset-attempt}"
    ;;
esac
