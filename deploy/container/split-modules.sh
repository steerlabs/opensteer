#!/bin/sh
# sh split-modules.sh APP MODULES LAYER: moves the third-party packages of a deployed app (its
# node_modules, MODULES inside APP) out of it into LAYER/app/MODULES, the tree its image copies to
# / before the app, as one layer. A Home downloads a layer again when a single byte of it differs,
# so this one holds nothing that changes while the packages stay the same:
#   - not this workspace's own packages: the app's bundle has them already (scripts/tsup-node-app.ts);
#   - not pnpm's own records, which say when it installed;
#   - one fixed time on every entry, the folders above the packages included. Copying to / keeps
#     them; COPY into a folder an image already has writes that folder again, with the time of the
#     build. Without this the layer is the same only while the builder still has its cache.
set -eu
app=$1 modules=$2 layer=$3
mkdir -p "$layer/app/$(dirname "$modules")"
mv "$app/$modules" "$layer/app/$modules"
cd "$layer/app/$modules"
rm -rf .modules.yaml .pnpm-workspace-state*.json .pnpm/lock.yaml @opensteer .pnpm/node_modules/@opensteer
if [ -d .pnpm ]; then
  # A deployed workspace package is stored under the folder it came from (NAME@file+packages+…).
  find .pnpm -maxdepth 1 -name '*@file+*' -exec rm -rf {} +
  # What only pointed at them: a link here must lead to a package.
  find . -type l ! -exec test -e {} ';' -exec rm -f {} +
fi
TZ=UTC0 find "$layer" -exec touch -h -t 197001010000 {} +
