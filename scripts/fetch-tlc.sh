#!/usr/bin/env bash
# Fetch the pinned tla2tools.jar (scripts/tla2tools.lock: "<url> <sha256>") into .tools/.
# To upgrade TLC, change the lock to another official release and its sha256.
set -euo pipefail
cd "$(dirname "$0")/.."
read -r url sha < scripts/tla2tools.lock
mkdir -p .tools
curl -fsSL --retry 3 -o .tools/tla2tools.jar "$url"
echo "$sha  .tools/tla2tools.jar" | sha256sum -c -
