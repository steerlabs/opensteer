#!/bin/bash
# fetch.sh OLDTAG OLDSHA NEWTAG NEWSHA: two Mac apps, each only if it is that very file; the new one goes into Applications
set -euo pipefail; say() { echo "$(date -u +%T) $*"; }; t="$RUNNER_TEMP"
one() { # tag-or-run:ID sha name
  mkdir -p "$t/$3"
  if [ "${1#run:}" != "$1" ]; then r=${1#run:}; say "waiting for the build of run $r"
    for i in $(seq 1 240); do n=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$r/artifacts?per_page=50" --jq '[.artifacts[]|select(.name=="desktop-beta")]|length' || echo 0); [ "$n" = 0 ] || break; sleep 15; done
    gh run download "$r" -R "$GITHUB_REPOSITORY" -n desktop-beta -D "$t/$3"
  else gh release download "$1" --repo "$GITHUB_REPOSITORY" --dir "$t/$3" --pattern Opensteer-mac-arm64.zip; fi
  is=$(shasum -a 256 "$t/$3/Opensteer-mac-arm64.zip" | cut -d' ' -f1); say "$3 $1 SHA256 $is"; [ "$2" = - ] || [ "$is" = "$2" ] || { echo "another file than $2"; exit 1; }
  [ "$3" = new ] && { mkdir -p "$t/look"; echo "SHA256 $is  $1" > "$t/look/SUM.txt"; }
  ditto -x -k "$t/$3/Opensteer-mac-arm64.zip" "$t/$3"; }
one "$3" "$4" new; if [ "$1" = "$3" ]; then mkdir -p "$t/old"; cp -Rc "$t/new/Opensteer.app" "$t/old/"; else one "$1" "$2" old; fi
for v in old new; do r="$t/$v/Opensteer.app/Contents/Resources"; mkdir -p "$t/res-$v" "$t/code-$v"
  cp -Rc "$r/personal-runtime" "$r/process-supervisor" "$r/cloudflared" "$t/res-$v/"; cp -Rc "$r/app.asar" "$r/app.asar.unpacked" "$t/code-$v/"; done
mv "$t/new/Opensteer.app" /Applications/; say unpacked
codesign --verify --deep --strict /Applications/Opensteer.app && say "signature whole" | tee -a "$t/look/SUM.txt" || say "SIGNATURE BROKEN" | tee -a "$t/look/SUM.txt"
spctl --assess --type execute -vv /Applications/Opensteer.app 2>&1 | head -4 | tee -a "$t/look/SUM.txt" || true
say "version $(plutil -extract CFBundleShortVersionString raw /Applications/Opensteer.app/Contents/Info.plist)" | tee -a "$t/look/SUM.txt"
