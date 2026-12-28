#!/bin/bash
# TRIAL ONLY, on a Mac that may be thrown away. scene.sh <ordinary|hint|refused>
#
# ordinary: there and back, with an agent at work on the computer that is left.
# hint: what the app knows about AI sign-ins on the other computer before the switch.
# refused: a third computer and a browser, while the new Home refuses sign-ins for 30 seconds.
#
# The scenes share this Mac and the built app, and nothing else: each has its own folder, people,
# database and certificate authority, and what one left running is ended before the next.
set -euo pipefail
scene="$1"
# PostgreSQL's socket path may have 104 bytes at most.
case "$scene" in
  ordinary) root=/private/tmp/sw ;;
  hint) root=/private/tmp/sx ;;
  refused) root=/private/tmp/sy ;;
  lookone) root=/private/tmp/sm ;;
  looktwo) root=/private/tmp/sn ;;
  *) echo "no such scene: $scene" >&2; exit 2 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
export OPENSTEER_PERSONAL_E2E_RESOURCES="${LOOK_RESOURCES:-$RUNNER_TEMP/resources}"
export SWITCH_SCENE="$scene" SWITCH_ROOT="$root" SWITCH_OUT="$RUNNER_TEMP/switch/$scene"
bash "$here/prepare.sh" "$OPENSTEER_PERSONAL_E2E_RESOURCES"
if [ -d "$RUNNER_TEMP/res-old" ]; then cp -R "$RUNNER_TEMP/res-new/cloudflared/." "$RUNNER_TEMP/res-old/cloudflared/"; fi
code=0
NODE_EXTRA_CA_CERTS="$root/tls/ca.pem" TMPDIR="$root/" \
  pnpm exec tsx "$here/play.ts" || code=$?
ps -axo pid=,command= | awk -v root="$root/" -v self=$$ '$1 != self && index($0, root) && !/awk/' |
  while read -r pid command; do
    echo "still running after $scene: ${command:0:160}"
    kill -9 "$pid" 2>/dev/null || true
  done
exit "$code"
