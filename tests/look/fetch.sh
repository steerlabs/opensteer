#!/bin/bash
# fetch.sh TAG SHA256: one Beta's Mac app into Applications, only if it is that very file
set -euo pipefail; say() { echo "$(date -u +%T) $*"; }
gh release download "$1" --repo "$GITHUB_REPOSITORY" --dir "$RUNNER_TEMP/app" --pattern Opensteer-mac-arm64.zip; say downloaded
is=$(shasum -a 256 "$RUNNER_TEMP/app/Opensteer-mac-arm64.zip" | cut -d' ' -f1); say "SHA256 $is"; [ "$is" = "$2" ] || { echo "another file than $2"; exit 1; }
ditto -x -k "$RUNNER_TEMP/app/Opensteer-mac-arm64.zip" /Applications; say unpacked
codesign --verify --deep --strict /Applications/Opensteer.app && say "signature whole"
spctl --assess --type execute -vv /Applications/Opensteer.app 2>&1 | head -4 || true
plutil -extract CFBundleShortVersionString raw /Applications/Opensteer.app/Contents/Info.plist
