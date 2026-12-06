#!/usr/bin/env bash
# Fetch tla2tools.jar from the official TLA+ GitHub release into .tools/.
# scripts/tla2tools.lock ("<url> <sha256>") pins it once a release is chosen.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .tools
jar=.tools/tla2tools.jar lock=scripts/tla2tools.lock
note() { echo "$1"; [[ ${GITHUB_ACTIONS:-} == true ]] && echo "::notice title=tla2tools::$1"; return 0; }
if [[ -f $lock ]]; then
  read -r url sha < "$lock"
  curl -fsSL --retry 3 -o "$jar" "$url"
  echo "$sha  $jar" | sha256sum -c -
  exit 0
fi
for tag in v1.7.4 v1.8.0; do
  url=https://github.com/tlaplus/tlaplus/releases/download/$tag/tla2tools.jar
  if curl -fsSL --retry 3 -o "$jar" "$url"; then
    note "unpinned: $url $(sha256sum "$jar" | cut -d' ' -f1)"
    exit 0
  fi
done
echo "no TLA+ release could be fetched" >&2
exit 1
