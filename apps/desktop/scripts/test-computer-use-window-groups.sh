#!/bin/bash
set -euo pipefail
if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'EOF'
Usage (inside pnpm test:vm, starting in apps/desktop):
  pnpm test:vm -- --mobile bash scripts/test-macos-journeys.sh windows
  pnpm test:vm -- --mobile env OPENSTEER_WINDOW_GROUP_CASES=members,focus bash scripts/test-computer-use-window-groups.sh

Environment variables:
  OPENSTEER_WINDOW_GROUP_CASES  Comma-separated cases (default: current,settle,cancellation,video,members,focus,receipt-switch,read-only;
                                the registered `windows` journey runs current,settle,cancellation,video,receipt-switch,read-only;
                                select members and focus explicitly when needed)
  OPENSTEER_JOURNEY_OUT         Output directory (writes runner.log, per-case exit-code.txt and seconds.txt)

Host-fake unit coverage for AX recovery, Stop/deadline gates and Tab receipts:
  swift test --package-path apps/desktop/native/computer-use --filter FoldedWindowReviewTests
EOF
  exit 0
fi
[[ -f "$HOME/.opensteer-test-guest" || ( "$HOME" == /Users/admin && -d "$HOME/opensteer-job" ) ]] || { echo 'Use pnpm test:vm (or pass --help)'; exit 2; }
out="${OPENSTEER_JOURNEY_OUT:-$HOME/opensteer-job/artifacts/window-groups}"
mkdir -p "$out"
# A crashed journey can leave app children holding stdout. A tee pipe would
# keep the VM's command open after the result, preventing export and teardown.
exec > "$out/runner.log" 2>&1
if [[ -n "${OPENSTEER_JOURNEY_APPS:-}" ]]; then
  work="$OPENSTEER_JOURNEY_APPS"
  apps="$work"
else
  mkdir -p "$HOME/Applications"
  work=$(mktemp -d "${OPENSTEER_LEGACY_TEMP_ROOT:-$HOME/Applications}/opensteer-window-groups.XXXXXX")
  # The helper finds an app only where a person's apps live, so the fixture
  # apps go in this guest's ~/Applications even when the build stays in the
  # journey's own temporary root.
  apps=$(mktemp -d "$HOME/Applications/opensteer-window-groups-apps.XXXXXX")
fi
# Only the compiled journey may be shared, between passes of one run that name
# the same directory; fixture apps are still built for each pass.
build="${OPENSTEER_WINDOW_GROUP_BUILD:-$work}"
journey_pid=''
cleanup() {
  status=$?
  if [[ -n "$journey_pid" ]]; then kill "$journey_pid" 2>/dev/null || true; wait "$journey_pid" 2>/dev/null || true; fi
  if [[ -z "${OPENSTEER_JOURNEY_APPS:-}" ]]; then rm -rf "$work" "$apps"; fi
  exit "$status"
}
trap cleanup EXIT INT TERM
fixture="$apps/WindowGroupFixture.app"
if [[ ! -x "$work/Journey" ]]; then
mkdir -p "$fixture/Contents/MacOS"
xcrun swiftc native/computer-use/Tests/Fixtures/WindowGroupJourney/Receiver.swift -o "$fixture/Contents/MacOS/Receiver"
cat > "$fixture/Contents/Info.plist" <<'PLIST'
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Receiver</string><key>CFBundleIdentifier</key><string>com.opensteer.window-group-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleName</key><string>Window Group Fixture</string></dict></plist>
PLIST
/usr/libexec/PlistBuddy -c "Add :FixtureOutput string $out" "$fixture/Contents/Info.plist"
codesign --force --sign - "$fixture"
other_fixture=''
if [[ "${OPENSTEER_MAC_OWNER_INPUT_JOURNEY:-}" == 1 ]]; then
  other_fixture="$apps/OtherOwnerFixture.app"
  ditto --norsrc --noextattr --noqtn "$fixture" "$other_fixture"
  /usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier com.opensteer.owner-other-fixture' "$other_fixture/Contents/Info.plist"
  export OPENSTEER_MAC_OWNER_OTHER_APP="$other_fixture"
fi
peer_fixture="$apps/PeerFixture.app"
ditto --norsrc --noextattr --noqtn "$fixture" "$peer_fixture"
/usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier com.opensteer.window-group-peer-fixture' "$peer_fixture/Contents/Info.plist"
/usr/libexec/PlistBuddy -c 'Set :CFBundleName Window Group Peer Fixture' "$peer_fixture/Contents/Info.plist"
codesign --force --sign - "$peer_fixture"
export OPENSTEER_WINDOW_GROUP_PEER_APP="$peer_fixture"
pnpm build:computer-use-helper --requirement-only
if [[ ! -x "$build/Journey" ]]; then
bash scripts/test-support/build-apple-data-module.sh "$build"
sources=()
while IFS= read -r file; do sources+=("$file"); done < <(find native/computer-use/Sources/ComputerUseCore -name '*.swift' | sort)
xcrun swiftc -whole-module-optimization -parse-as-library -module-name ComputerUseCore -swift-version 5 -I "$build" -L "$build" -lOpensteerHelperWire -lMacOSSigning -o "$build/Journey" "${sources[@]}" native/computer-use/Tests/Fixtures/WindowGroupJourney/Journey.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/Contracts.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/Video.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/Wire.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/Person.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/OwnerLatency.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/BatchCancellation.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/Lifetime.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/ReceiptSwitch.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/Focus.swift native/computer-use/Tests/Fixtures/WindowGroupJourney/Sharing.swift
fi
fi
other_fixture=''
if [[ "${OPENSTEER_MAC_OWNER_INPUT_JOURNEY:-}" == 1 ]]; then
  other_fixture="$apps/OtherOwnerFixture.app"
  export OPENSTEER_MAC_OWNER_OTHER_APP="$other_fixture"
fi
peer_fixture="$apps/PeerFixture.app"
export OPENSTEER_WINDOW_GROUP_PEER_APP="$peer_fixture"
suite_result=0
base_out="$out"
IFS=',' read -r -a cases <<< "${OPENSTEER_WINDOW_GROUP_CASES:-current,settle,cancellation,video,members,focus,receipt-switch,read-only}"
for selected in "${cases[@]}"; do
  unset OPENSTEER_WINDOW_GROUP_VIDEO_FIRST OPENSTEER_WINDOW_GROUP_VIDEO_ONLY OPENSTEER_WINDOW_GROUP_OVERLAY OPENSTEER_WINDOW_GROUP_CURRENT_ONLY
  case "$selected" in
    cancellation|settle|focus|receipt-switch|read-only) ;;
    members) ;;
    video) export OPENSTEER_WINDOW_GROUP_VIDEO_FIRST=1 OPENSTEER_WINDOW_GROUP_VIDEO_ONLY=1 ;;
    current) export OPENSTEER_WINDOW_GROUP_OVERLAY=1 OPENSTEER_WINDOW_GROUP_CURRENT_ONLY=1 ;;
    *) echo "Unknown native selection: $selected"; exit 2 ;;
  esac
  export OPENSTEER_WINDOW_GROUP_SELECTION="$selected"
  out="$base_out/$selected"
  mkdir -p "$out"
  /usr/libexec/PlistBuddy -c "Set :FixtureOutput $out" "$fixture/Contents/Info.plist"
  codesign --force --sign - "$fixture"
  if [[ -n "$other_fixture" ]]; then
    mkdir -p "$out/other-app"
    /usr/libexec/PlistBuddy -c "Set :FixtureOutput $out/other-app" "$other_fixture/Contents/Info.plist"
    codesign --force --sign - "$other_fixture"
  fi
  if [[ "$selected" == "read-only" ]]; then
    mkdir -p "$out/peer-app"
    /usr/libexec/PlistBuddy -c "Set :FixtureOutput $out/peer-app" "$peer_fixture/Contents/Info.plist"
    codesign --force --sign - "$peer_fixture"
  fi
  selection_start=$SECONDS
  "$build/Journey" "$out" "$fixture" &
  journey_pid=$!
  set +e
  wait "$journey_pid"
  status=$?
  journey_pid=''
  set -e
  printf '%s\n' "$((SECONDS-selection_start))" > "$out/seconds.txt"
  printf '%s\n' "$status" > "$out/exit-code.txt"
  if [[ "$status" != 0 ]]; then suite_result=1; fi

done
out="$base_out"
exit "$suite_result"
