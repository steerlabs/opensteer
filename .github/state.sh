#!/bin/bash
f=packages/harness-codex/src/codex-driver.state.test.ts
echo "after the stop:"; pnpm exec vitest run $f -t 'LATE: ' 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep -oE 'STATE .*'
for i in $(seq 1 16); do (while :; do :; done) & loops="$loops $!"; done
for w in 1 2; do ( for i in $(seq 1 30); do l=/tmp/s-$w-$i.log; pnpm exec vitest run $f -t 'H2.a.: interrupts a late follow-up' > $l 2>&1 && r=ok || r=RED; echo "$r $(sed 's/\x1b\[[0-9;]*m//g' $l | grep -oE 'STATE .*' | head -1) $(sed 's/\x1b\[[0-9;]*m//g' $l | grep -oE 'state.test.ts:[0-9]+' | sort -u | head -2 | tr '\n' ' ')"; done ) & p="$p $!"; done; wait $p; kill $loops; echo counted
