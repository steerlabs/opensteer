#!/bin/bash
set -euo pipefail
work="${1:?Pass the fixture build directory}"
support=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# SwiftPM supplies the shared wire and signing modules.
bash "$support/link-owner-view-helper.sh" --dependencies "$work"
