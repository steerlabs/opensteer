#!/bin/bash
# slow.sh OLDFILE NEWFILE PATTERN: three rounds each, with every file operation in the temporary folder later by so many ms
for d in 0 20 40 60 80 100 120 150 200; do for v in OLD NEW; do [ $v = OLD ] && f="$1" || f="$2"; r=; p=
  for i in 1 2 3; do ( l=/tmp/w-$v-$d-$i.log; SLOW_DISK_MS=$d NODE_OPTIONS="--import $PWD/.github/slow.mjs" pnpm exec vitest run "$f" -t "$3" > $l 2>&1 && echo ok > $l.r || echo "RED:$(sed 's/\x1b\[[0-9;]*m//g' $l | grep -oE 'test.ts:[0-9]+:[0-9]+|timed out in [0-9]+ms' | head -1)" > $l.r ) & p="$p $!"; done; wait $p
  echo "delay $d $v $(cat /tmp/w-$v-$d-*.r | sort | uniq -c | tr -s ' ' | tr '\n' ' ') $(sed 's/\x1b\[[0-9;]*m//g' /tmp/w-$v-$d-*.log | grep -oE 'STATE a=0.*' | sort | uniq -c | tr -s ' ' | tr '\n' ' ')"; done; done
