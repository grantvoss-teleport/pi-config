#!/usr/bin/env bash
# Register this repo as a local Pi package (loaded in place, not copied).
set -euo pipefail
cd "$(dirname "$0")"
command -v pi >/dev/null || { echo "pi not found on PATH" >&2; exit 1; }
pi install "$(pwd)"
pi list
echo "Installed. Restart Pi or run /reload in open sessions."
