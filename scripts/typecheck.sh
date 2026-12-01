#!/usr/bin/env bash
# Type-check extensions against the Pi version currently installed.
set -euo pipefail
cd "$(dirname "$0")/.."
PI_HOME="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
version="$(cat "$PI_HOME/install/current-version")"
ln -sfn "$PI_HOME/install/releases/$version/node_modules" node_modules
exec npx -y -p typescript@5 tsc --noEmit -p .
