#!/usr/bin/env bash
set -eu
source "$(dirname "$0")/update.sh"
OPENSTEER_HOST_DATA_DIR=$(mktemp -d)
export OPENSTEER_HOST_DATA_DIR
trap 'rm -rf -- "$OPENSTEER_HOST_DATA_DIR"' EXIT
compose() { shift 3; "$@"; }
cd "$OPENSTEER_HOST_DATA_DIR"
if idle_update scheduled-update; then exit 1; fi
echo 4102444800 > idle-update-until
touch idle-sleep
if idle_update scheduled-update; then exit 1; fi
rm idle-sleep
idle_update scheduled-update
test -f idle-updating
idle_update finished
test ! -f idle-updating
# With no quiet hour in three days it goes on as it does on any other Home.
rm -f idle-update-until
if idle_update scheduled-update; then exit 1; fi
if idle_update scheduled-update; then exit 1; fi
test -f idle-update-wanted
touch -t 202601010000 idle-update-wanted
touch idle-sleep
if idle_update scheduled-update; then exit 1; fi
rm idle-sleep
idle_update scheduled-update
# A transient fetch failure must not buy another three days.
idle_update finished
idle_update scheduled-update
idle_update installed
idle_update finished
if idle_update scheduled-update; then exit 1; fi
