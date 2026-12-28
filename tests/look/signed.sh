#!/bin/bash
set -uo pipefail; say() { echo "$(date -u +%T) $*"; }; o="$RUNNER_TEMP/look/signed"; mkdir -p "$o"; A=/Applications/Opensteer.app/Contents
of() { ps -axo pid=,ppid=,command= | grep -F "$1" | grep -v grep; }; every() { ps -axo pid=,ppid=,command= | grep -i opensteer | grep -vE "grep|runner/work|hosted-compute|signed.sh"; }; every > "$o/before.txt"
open -a /Applications/Opensteer.app; say opened
for i in $(seq 1 30); do p=$(pgrep -f "^$A/MacOS/" | head -1); [ -n "$p" ] && break; sleep 1; done; say "main process ${p:-none}"
for i in 5 10 15; do sleep 5; screencapture -x "$o/screen-$i.png" && say "picture after $i s $(stat -f %z "$o/screen-$i.png")"; done
every > "$o/while.txt"; "$RUNNER_TEMP/ax" "$p" dump > /dev/null 2>&1; sleep 4; "$RUNNER_TEMP/ax" "$p" dump > "$o/names.txt" 2>&1; head -40 "$o/names.txt"
of "$A/" > "$o/processes.txt"; say "processes $(wc -l < "$o/processes.txt")"; cut -d' ' -f1-3 "$o/processes.txt" | head -20
osascript -e 'tell application "Opensteer" to quit' 2>&1 | head -2 || true
for i in $(seq 1 20); do sleep 1; kill -0 "$p" 2>/dev/null || break; done; say "main process gone after $i s: $(kill -0 "$p" 2>/dev/null && echo no || echo yes)"
while read -r pid _; do kill -0 "$pid" 2>/dev/null && ps -o pid=,command= -p "$pid" | cut -c1-150; done < "$o/processes.txt"; say "that is what is left of the app"; sleep 10; every | cut -c1-200 > "$o/after.txt"; say "called Opensteer: before $(wc -l < "$o/before.txt") while $(wc -l < "$o/while.txt") ten seconds after $(wc -l < "$o/after.txt")"; cat "$o/after.txt"
ls ~/Library/"Application Support" | grep -i opensteer; ls ~/Library/Logs 2>/dev/null | grep -i opensteer; exit 0
