#!/bin/bash
# drag.sh LABEL JOURNEY SORT TIMES
cp .github/v/$2.txt apps/web/scripts/tab-drag-journey.ts; cp .github/v/$3.txt apps/web/src/components/workspace/use-row-sort.ts
for i in $(seq 1 $4); do pnpm --filter @opensteer/web test:journeys --jobs 1 --evidence /tmp/ev-$1-$i tab-drag > /tmp/d-$1-$i.log 2>&1; echo "$1 $i exit $?"; sed 's/\x1b\[[0-9;]*m//g' /tmp/d-$1-$i.log | grep -E '^(ok|FAIL) +(a push that|a scroll of the|a wheel scroll|a drop while|a group dropped)|^FAIL|failed .* in|passed in' | cut -c1-190 | sort -u | sed "s/^/$1 $i | /"; done
git checkout -q apps/web/scripts/tab-drag-journey.ts apps/web/src/components/workspace/use-row-sort.ts
