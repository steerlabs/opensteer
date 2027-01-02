#!/usr/bin/env bash
set -euo pipefail
deploy_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
source "$deploy_dir/update.sh"
OPENSTEER_HOST_DATA_DIR=$(mktemp -d)
export OPENSTEER_HOST_DATA_DIR
home_tmp=$(mktemp -d)
trap 'rm -rf -- "$OPENSTEER_HOST_DATA_DIR" "$home_tmp"' EXIT
expect_defer() {
  local rc=0
  idle_update "$1" || rc=$?
  test "$rc" -eq 75
}
compose() { shift 3; "$@"; }
cd "$OPENSTEER_HOST_DATA_DIR"

# Genuine not-now outside window and while sleeping returns explicit 75.
expect_defer scheduled-update
echo 4102444800 > idle-update-until
touch idle-sleep
expect_defer scheduled-update
expect_defer update
rm idle-sleep
idle_update scheduled-update
test -f idle-updating
idle_update finished
test ! -f idle-updating
echo "ok: genuine not-now and window allow"

# With no quiet hour in three days it goes on as it does on any other Home.
rm -f idle-update-until
expect_defer scheduled-update
expect_defer scheduled-update
test -f idle-update-wanted
touch -t 202601010000 idle-update-wanted
touch idle-sleep
expect_defer scheduled-update
rm idle-sleep
idle_update scheduled-update
# A transient fetch failure must not buy another three days.
idle_update finished
idle_update scheduled-update
idle_update installed
idle_update finished
expect_defer scheduled-update
echo "ok: three-day fallback and installed reset"

# Host stopped: compose exec fails, so the update proceeds to repair it.
compose() {
  echo 'service "host" is not running' >&2
  return 1
}
idle_update scheduled-update
idle_update update
echo "ok: host stopped allows update"

# Host crashing: exit 137 or exit 75 without the marker must not block repair.
compose() { return 137; }
idle_update scheduled-update
idle_update update
compose() {
  echo 'crash output'
  return 75
}
idle_update scheduled-update
compose() {
  printf '%s\n' 'opensteer-idle-defer'
  return 1
}
idle_update scheduled-update
echo "ok: host crashing and mismatched defer allow update"

# Verify update --retry (update_home update with retry_failed=true) across stopped,
# crashing, and genuinely sleeping Host states.
source "$deploy_dir/common.sh"
source "$deploy_dir/update.sh"
home_dir="$home_tmp/home"
release_dir="$deploy_dir"
mkdir -p "$home_dir/releases/v1"
: > "$home_dir/managed"
printf "OPENSTEER_IDLE_HOME='all'\nOPENSTEER_HOME_HOSTNAME='home.test'\n" > "$home_dir/config.env"
ln -s releases/v1 "$home_dir/current"
cat > "$home_dir/releases/v1/images.env" <<'EOF'
OPENSTEER_HOME_VERSION=0.2.1
OPENSTEER_HOME_HOST_IMAGE=example.invalid/host@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
OPENSTEER_HOME_GATEWAY_IMAGE=example.invalid/gateway@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
OPENSTEER_HOME_RUNNER_IMAGE=example.invalid/runner@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
OPENSTEER_HOME_BROWSER_RUNTIME_IMAGE=example.invalid/browser@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
OPENSTEER_HOME_BROWSER_EGRESS_IMAGE=example.invalid/egress@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
OPENSTEER_HOME_CHANNEL_RUNTIME_IMAGE=example.invalid/channel@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
EOF
managed_release() {
  cat > "$1" <<'EOF'
{
  "version": "0.2.2",
  "images": {
    "host": "example.invalid/host@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "gateway": "example.invalid/gateway@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "runner": "example.invalid/runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "browser-runtime": "example.invalid/browser@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "browser-egress": "example.invalid/egress@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "channel-runtime": "example.invalid/channel@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  }
}
EOF
  : > "$2"
}
# Record 0.2.2 as a previously failed release so only --retry (retry_failed=true) proceeds.
managed_release "$home_tmp/m.json" "$home_tmp/r.json"
release_to_env "$home_tmp/m.json" "$home_tmp/m.env" true
failed_id=$(release_identity "$home_tmp/m.env" "")
printf '%s %s 2027-01-01T00:00:00Z local\n' "0.2.2" "$failed_id" > "$home_dir/update.failed"
pod_state() {
  echo "retry-reached" >&2
  return 1
}

# Stopped Host + update --retry must pass idle_update and reach retry execution.
compose() {
  echo 'service "host" is not running' >&2
  return 1
}
rc=0
out=$(retry_failed=true update_home update 2>&1) || rc=$?
test "$rc" -ne 0
grep -q 'retry-reached' <<< "$out"
if grep -q 'Waiting for a quiet update window.' <<< "$out"; then exit 1; fi
echo "ok: stopped host + update --retry"

# Crashing Host + update --retry must also pass idle_update and reach retry execution.
compose() { return 137; }
rc=0
out=$(retry_failed=true update_home update 2>&1) || rc=$?
test "$rc" -ne 0
grep -q 'retry-reached' <<< "$out"
if grep -q 'Waiting for a quiet update window.' <<< "$out"; then exit 1; fi
echo "ok: crashing host + update --retry"

# Without --retry, the failed release still waits for update --retry (not idle window).
out=$(retry_failed=false update_home update 2>&1)
grep -q 'update --retry' <<< "$out"
if grep -q 'retry-reached' <<< "$out"; then exit 1; fi
echo "ok: failed release waits without --retry"

# Running Host with genuine idle-sleep deferral still waits even on update --retry.
compose() { shift 3; "$@"; }
touch "$OPENSTEER_HOST_DATA_DIR/idle-sleep"
out=$(retry_failed=true update_home update 2>&1)
grep -q 'Waiting for a quiet update window.' <<< "$out"
if grep -q 'retry-reached' <<< "$out"; then exit 1; fi
rm -f "$OPENSTEER_HOST_DATA_DIR/idle-sleep"
echo "ok: genuine idle-sleep defers update --retry"
