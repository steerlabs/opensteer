#!/bin/bash
# mut.sh NAME SOURCE TEST PATTERN OLD NEW: the test must be red with NEW in place of OLD
cp "$2" /tmp/keep.ts; python3 - "$2" "$5" "$6" <<'E' || exit 1
import sys; f,o,n=sys.argv[1:]; t=open(f).read(); assert t.count(o)==1,(t.count(o),o); open(f,'w').write(t.replace(o,n))
E
if pnpm exec vitest run "$3" -t "$4" > /tmp/mut.log 2>&1; then echo "$1: GREEN, NOT CAUGHT"; else echo "$1: red as wanted: $(sed 's/\x1b\[[0-9;]*m//g' /tmp/mut.log | grep -E 'AssertionError|Error:|timed out' | head -1 | cut -c1-120)"; fi; cp /tmp/keep.ts "$2"
